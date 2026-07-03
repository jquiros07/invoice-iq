import { SQSEvent } from 'aws-lambda';
import { TextractClient, AnalyzeDocumentCommand, Block } from '@aws-sdk/client-textract';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand, GetCommand } from '@aws-sdk/lib-dynamodb';
import { S3Client, HeadObjectCommand } from '@aws-sdk/client-s3';
import { SESClient, SendEmailCommand } from '@aws-sdk/client-ses';
import { CognitoIdentityProviderClient, AdminGetUserCommand } from '@aws-sdk/client-cognito-identity-provider';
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

        const insights = analyzeInvoiceInsights(invoiceId, fields, lineItems);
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

const CATEGORY_KEYWORDS: [RegExp, string][] = [
  [/\baws\b|azure|google cloud|\bgcp\b|digitalocean|vercel|netlify|cloudflare|heroku|linode|render|railway|fastly|akamai|hosting|domain registrar|\bcdn\b/i, 'Cloud Infrastructure'],
  [/slack|notion|figma|jira|atlassian|confluence|trello|asana|monday\.com|github|gitlab|bitbucket|zoom|dropbox|\bbox\b|salesforce|hubspot|jetbrains|intellij|microsoft 365|office 365|google workspace|adobe|canva|miro|airtable|zendesk|intercom|docusign|calendly|1password|lastpass|\bokta\b|datadog|sentry|new relic|pagerduty|twilio|sendgrid|mailchimp|stripe|quickbooks|\bxero\b|zapier|loom|linear|clickup|anthropic|claude|openai|chatgpt|saas|subscription|software license/i, 'Software Subscriptions'],
  [/consulting|contractor|freelance|professional services|staffing|upwork|fiverr|toptal/i, 'Contractors & Consulting'],
  [/legal|attorney|law firm|\baudit\b|accounting firm|notary|patent/i, 'Legal & Professional Services'],
  [/google ads|facebook ads|meta ads|linkedin ads|twitter ads|\bads\b|advertising|marketing|semrush|ahrefs|hootsuite|buffer/i, 'Marketing & Advertising'],
  [/payroll|benefits|health insurance|\bgusto\b|\badp\b|rippling|justworks|trinet/i, 'Payroll & Benefits'],
  [/office|supplies|stationery|\brent\b|lease|electric|gas company|water|utility|utilities|wework|regus|internet service|comcast|verizon|at&t/i, 'Office & Facilities'],
  [/flight|hotel|airline|uber|lyft|taxi|travel|airbnb|expedia|marriott|hilton|delta air|united air|southwest/i, 'Travel & Entertainment'],
  [/laptop|monitor|hardware|equipment|\bdell\b|apple store|lenovo|\bhp\b|cisco|logitech/i, 'Equipment & Hardware'],
];

const parseAmount = (value: string | undefined): number | null => {
  if (!value) return null;
  const num = parseFloat(value.replace(/[^0-9.-]/g, ''));
  return Number.isFinite(num) ? num : null;
};

const guessCategory = (vendorName: string | undefined): string => {
  if (!vendorName) return 'Uncategorized';
  return CATEGORY_KEYWORDS.find(([pattern]) => pattern.test(vendorName))?.[1] ?? 'Uncategorized';
};

const analyzeInvoiceInsights = (
  invoiceId: string,
  fields: Record<string, string>,
  lineItems: Record<string, string>[],
): InvoiceInsights => {
  console.log('[insights] computing rule-based insights', { invoiceId });

  const vendor = fields['What is the vendor name?'];
  const dueDate = fields['What is the due date?'];
  const total = parseAmount(fields['What is the total amount due?']);
  const subtotal = parseAmount(fields['What is the subtotal?']);
  const tax = parseAmount(fields['What is the tax amount?']);

  const anomalies: string[] = [];

  if (subtotal !== null && tax !== null && total !== null && Math.abs(subtotal + tax - total) > 0.01) {
    anomalies.push(`Subtotal (${subtotal.toFixed(2)}) plus tax (${tax.toFixed(2)}) does not match total (${total.toFixed(2)}).`);
  }

  const amountKey = lineItems[0] && Object.keys(lineItems[0]).find((h) => /amount|total|price/i.test(h));

  if (amountKey && subtotal !== null) {
    const lineItemSum = lineItems.reduce((sum, item) => sum + (parseAmount(item[amountKey]) ?? 0), 0);
    if (Math.abs(lineItemSum - subtotal) > 0.01) {
      anomalies.push(`Line items sum to ${lineItemSum.toFixed(2)}, which does not match the subtotal (${subtotal.toFixed(2)}).`);
    }
  }

  const keyInsights: string[] = [];
  if (lineItems.length > 0) {
    keyInsights.push(`Invoice contains ${lineItems.length} line item${lineItems.length === 1 ? '' : 's'}.`);
  }
  if (dueDate) {
    keyInsights.push(`Payment due ${dueDate}.`);
  }
  if (total !== null) {
    keyInsights.push(`Total amount due is ${total.toFixed(2)}.`);
  }

  const summary = vendor && total !== null
    ? `Invoice from ${vendor} for ${total.toFixed(2)}${dueDate ? `, due ${dueDate}` : ''}.`
    : 'Invoice processed; insufficient data for a detailed summary.';

  return { category: guessCategory(vendor), summary, anomalies, keyInsights };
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
