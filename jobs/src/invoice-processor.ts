import { SQSEvent } from 'aws-lambda';
import { TextractClient, AnalyzeDocumentCommand, Block } from '@aws-sdk/client-textract';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand, GetCommand } from '@aws-sdk/lib-dynamodb';
import { S3Client, HeadObjectCommand } from '@aws-sdk/client-s3';
import { SESClient, SendEmailCommand } from '@aws-sdk/client-ses';
import { CognitoIdentityProviderClient, AdminGetUserCommand } from '@aws-sdk/client-cognito-identity-provider';
import { GoogleGenAI, Type } from '@google/genai';
import { successTemplate, failureTemplate } from './email-templates';

const textract = new TextractClient({});
const dynamo = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const s3 = new S3Client({});
const ses = new SESClient({});
const cognito = new CognitoIdentityProviderClient({});

const requireEnv = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
};

const TABLE_NAME = requireEnv('TABLE_NAME');
const FROM_EMAIL = requireEnv('FROM_EMAIL');
const USER_POOL_ID = requireEnv('USER_POOL_ID');
const MAX_RECEIVE_COUNT = Number(requireEnv('MAX_RECEIVE_COUNT'));
const MAX_FILE_SIZE_MB = 10;

const genAI = new GoogleGenAI({ apiKey: requireEnv('GEMINI_API_KEY') });
const GEMINI_MODEL = 'gemini-3.6-flash';

const INVOICE_QUERIES = [
  { Text: 'What is the invoice number?' },
  { Text: 'What is the invoice date?' },
  { Text: 'What is the due date?' },
  { Text: 'What is the vendor name?' },
  { Text: 'What is the vendor address?' },
  { Text: 'What is the bill to name?' },
  { Text: 'What is the bill to address?' },
  { Text: 'What is the subtotal?' },
  { Text: 'What is the tax amount?' },
  { Text: 'What is the total amount due?' },
  { Text: 'What are the payment terms?' },
];

interface InvoiceInsights {
  category: string;
  summary: string;
  anomalies: string[];
  keyInsights: string[];
}

export const handler = async (event: SQSEvent): Promise<void> => {
  console.log('[processor] received batch', { count: event.Records.length });

  for (const sqsRecord of event.Records) {
    const messageId = sqsRecord.messageId;
    console.log('[processor] processing message', { messageId });

    let userEmail: string | undefined;
    let invoiceId: string = 'unknown';

    try {
      const s3Event = JSON.parse(sqsRecord.body);

      if (!Array.isArray(s3Event.Records)) {
        console.log('[processor] skipping non-S3 event message', { messageId });
        continue;
      }

      for (const s3Record of s3Event.Records) {
        const bucket = s3Record.s3.bucket.name;
        const key = decodeURIComponent(s3Record.s3.object.key.replace(/\+/g, ' '));
        const [, userId, recordInvoiceId] = key.split('/'); // uploads/{userId}/{invoiceId}/{fileName}
        invoiceId = recordInvoiceId;

        console.log('[processor] extracted s3 object', { bucket, key, userId, invoiceId });

        userEmail = await getUserEmail(userId);

        const existing = await dynamo.send(new GetCommand({
          TableName: TABLE_NAME,
          Key: { pk: `USER#${userId}`, sk: `INVOICE#${invoiceId}` },
        }));

        if (existing.Item) {
          console.log('[processor] invoice already processed, skipping', { invoiceId });
          continue;
        }

        const head = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
        const sizeMB = (head.ContentLength ?? 0) / (1024 * 1024);

        if (sizeMB > MAX_FILE_SIZE_MB) {
          console.warn('[processor] file too large, skipping', { invoiceId, sizeMB: sizeMB.toFixed(1) });
          await sendFailureEmail(userEmail, invoiceId, `File size ${sizeMB.toFixed(1)}MB exceeds the ${MAX_FILE_SIZE_MB}MB limit.`);
          continue;
        }

        const blocks = await analyzeInvoice(bucket, key);
        const fields = extractQueryResults(blocks);
        const lineItems = extractLineItems(blocks);

        console.log('[processor] extracted fields', { invoiceId, fields });
        console.log('[processor] extracted line items', { invoiceId, count: lineItems.length });

        const insights = await analyzeInvoiceInsights(invoiceId, fields, lineItems);
        console.log('[processor] insights ready', { invoiceId, insights });

        await storeInvoice({ userId, invoiceId, key, insights });

        console.log('[processor] stored invoice', { invoiceId });

        await sendSuccessEmail(userEmail, invoiceId, insights);

        console.log('[processor] success email sent', { invoiceId });
      }
    } catch (error) {
      console.error('[processor] failed to process message', { messageId, error });

      const receiveCount = Number(sqsRecord.attributes.ApproximateReceiveCount);
      const isFinalAttempt = receiveCount >= MAX_RECEIVE_COUNT;

      if (userEmail && isFinalAttempt) {
        const reason = error instanceof Error ? error.message : 'An unexpected error occurred.';
        await sendFailureEmail(userEmail, invoiceId, reason).catch((emailErr) =>
          console.error('[ses] failed to send failure email', { emailErr }),
        );
      }

      throw error; // rethrow so SQS retries and eventually sends to DLQ
    }
  }
};

const getUserEmail = async (userId: string): Promise<string> => {
  console.log('[cognito] fetching user email', { userId });

  const result = await cognito.send(
    new AdminGetUserCommand({ UserPoolId: USER_POOL_ID, Username: userId }),
  );

  const email = result.UserAttributes?.find((a) => a.Name === 'email')?.Value;

  if (!email) {
    throw new Error(`No email found for user ${userId}`);
  }

  return email;
};

const sendSuccessEmail = async (to: string, invoiceId: string, insights: InvoiceInsights): Promise<void> => {
  console.log('[ses] sending success email', { to, invoiceId });
  await sendEmail(to, `Invoice ${invoiceId} processed`, successTemplate(invoiceId, insights));
};

const sendFailureEmail = async (to: string, invoiceId: string, reason: string): Promise<void> => {
  console.log('[ses] sending failure email', { to, invoiceId, reason });
  await sendEmail(to, `Invoice ${invoiceId} processing failed`, failureTemplate(invoiceId, reason));
};

const sendEmail = async (to: string, subject: string, html: string): Promise<void> => {
  await ses.send(
    new SendEmailCommand({
      Source: FROM_EMAIL,
      Destination: { ToAddresses: [to] },
      Message: {
        Subject: { Data: subject },
        Body: { Html: { Data: html } },
      },
    }),
  );
};

const analyzeInvoice = async (bucket: string, key: string): Promise<Block[]> => {
  console.log('[textract] starting AnalyzeDocument', { bucket, key });

  const result = await textract.send(
    new AnalyzeDocumentCommand({
      Document: { S3Object: { Bucket: bucket, Name: key } },
      FeatureTypes: ['QUERIES', 'TABLES'],
      QueriesConfig: { Queries: INVOICE_QUERIES },
    }),
  );

  console.log('[textract] done', { blockCount: result.Blocks?.length ?? 0 });

  return result.Blocks ?? [];
};

const extractQueryResults = (blocks: Block[]): Record<string, string> => {
  const blockMap = new Map(blocks.map((b) => [b.Id, b]));
  const fields: Record<string, string> = {};

  for (const block of blocks) {
    if (block.BlockType !== 'QUERY') continue;

    const question = block.Query?.Text ?? '';
    const answerIds = block.Relationships?.find((r) => r.Type === 'ANSWER')?.Ids ?? [];
    const answer = answerIds.map((id) => blockMap.get(id)).find((b) => b?.BlockType === 'QUERY_RESULT');

    if (question && answer?.Text) {
      fields[question] = answer.Text;
    }
  }

  return fields;
};

const extractLineItems = (blocks: Block[]): Record<string, string>[] => {
  const blockMap = new Map(blocks.map((b) => [b.Id, b]));
  const lineItems: Record<string, string>[] = [];

  for (const block of blocks) {
    if (block.BlockType !== 'TABLE') continue;

    const cells = getChildCells(block, blockMap);
    const rows = buildRowGrid(cells, blockMap);
    const [headers, ...dataRows] = rows;

    if (!headers) continue;

    for (const row of dataRows) {
      lineItems.push(Object.fromEntries(headers.map((h, i) => [h, row[i] ?? ''])));
    }
  }

  return lineItems;
};

const getChildCells = (tableBlock: Block, blockMap: Map<string | undefined, Block>): Block[] => {
  const childIds = tableBlock.Relationships?.find((r) => r.Type === 'CHILD')?.Ids ?? [];
  return childIds.map((id) => blockMap.get(id)).filter((b): b is Block => b?.BlockType === 'CELL');
};

const buildRowGrid = (cells: Block[], blockMap: Map<string | undefined, Block>): string[][] => {
  const rows: string[][] = [];
  for (const cell of cells) {
    if (!cell.RowIndex || !cell.ColumnIndex) continue;
    rows[cell.RowIndex - 1] ??= [];
    rows[cell.RowIndex - 1][cell.ColumnIndex - 1] = getCellText(cell, blockMap);
  }
  return rows;
};

const getCellText = (cell: Block, blockMap: Map<string | undefined, Block>): string => {
  return (
    cell.Relationships?.find((r) => r.Type === 'CHILD')
      ?.Ids?.map((id) => blockMap.get(id)?.Text ?? '')
      .join(' ')
      .trim() ?? ''
  );
};

const INSIGHTS_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    category: {
      type: Type.STRING,
      description: 'A short spend category for this invoice, e.g. "Cloud Infrastructure", "Software Subscriptions", "Travel & Entertainment", "Office & Facilities", or "Uncategorized" if unclear.',
    },
    summary: {
      type: Type.STRING,
      description: 'A one-sentence summary of the invoice (vendor, amount, due date if available).',
    },
    anomalies: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'Inconsistencies or red flags in the invoice data, such as totals that do not add up. Empty array if none found.',
    },
    keyInsights: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'Notable facts about the invoice, such as the due date, total amount, or line item count.',
    },
  },
  required: ['category', 'summary', 'anomalies', 'keyInsights'],
};

const analyzeInvoiceInsights = async (
  invoiceId: string,
  fields: Record<string, string>,
  lineItems: Record<string, string>[],
): Promise<InvoiceInsights> => {
  console.log('[gemini] requesting insights', { invoiceId, model: GEMINI_MODEL });

  const prompt = [
    'You are analyzing an invoice whose fields and line items were extracted via OCR from a scanned document.',
    'Review the data below and identify the spend category, a one-sentence summary, any anomalies (e.g. totals that do not reconcile), and key insights.',
    '',
    'Extracted fields:',
    JSON.stringify(fields, null, 2),
    '',
    'Line items:',
    JSON.stringify(lineItems, null, 2),
  ].join('\n');

  const response = await genAI.models.generateContent({
    model: GEMINI_MODEL,
    contents: prompt,
    config: {
      responseMimeType: 'application/json',
      responseSchema: INSIGHTS_RESPONSE_SCHEMA,
    },
  });

  const text = response.text;

  if (!text) {
    throw new Error('Gemini returned an empty insights response');
  }

  const insights = JSON.parse(text) as InvoiceInsights;

  console.log('[gemini] insights ready', { invoiceId, insights });

  return insights;
};

const storeInvoice = async (params: {
  userId: string;
  invoiceId: string;
  key: string;
  insights: InvoiceInsights;
}): Promise<void> => {
  const { userId, invoiceId, key, insights } = params;

  console.log('[dynamo] storing invoice', { invoiceId });

  await dynamo.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: {
        pk: `USER#${userId}`,
        sk: `INVOICE#${invoiceId}`,
        invoiceId,
        s3Key: key,
        insights,
        status: 'PROCESSED',
        processedAt: new Date().toISOString(),
      },
    }),
  );
};
