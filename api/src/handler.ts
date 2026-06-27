import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { SESClient, VerifyEmailIdentityCommand } from '@aws-sdk/client-ses';
import { CognitoIdentityProviderClient, SignUpCommand, InitiateAuthCommand } from '@aws-sdk/client-cognito-identity-provider';
import { randomUUID } from 'crypto';
import { z } from 'zod';

const requireEnv = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
};

const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8),
  name: z.string().min(1),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

const ALLOWED_CONTENT_TYPES = new Set([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/tiff',
  'image/webp',
]);

const dynamo = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const s3 = new S3Client({});
const ses = new SESClient({});
const cognito = new CognitoIdentityProviderClient({});
const TABLE_NAME = requireEnv('TABLE_NAME');
const BUCKET_NAME = requireEnv('BUCKET_NAME');
const COGNITO_CLIENT_ID = requireEnv('COGNITO_CLIENT_ID');

export const handler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  const { httpMethod, path, pathParameters } = event;
  const requestId = event.requestContext.requestId;

  console.log('[api] incoming request', { requestId, httpMethod, path });

  try {
    if (httpMethod === 'POST' && path.toLowerCase() === '/register') {
      const result = await register(event);
      console.log('[api] response', { requestId, statusCode: result.statusCode });
      return result;
    }

    if (httpMethod === 'POST' && path.toLowerCase() === '/login') {
      const result = await login(event);
      console.log('[api] response', { requestId, statusCode: result.statusCode });
      return result;
    }

    const userId = event.requestContext.authorizer?.claims?.sub;
    if (!userId) {
      console.warn('[api] unauthorized request', { requestId, path });
      return response(401, { message: 'Unauthorized' });
    }

    console.log('[api] authenticated request', { requestId, userId });

    let result: APIGatewayProxyResult;

    switch (httpMethod) {
      case 'GET':
        if(path.toLowerCase() === '/invoices') {
          result = await listInvoices(userId);
          break;
        }
        if(path.toLowerCase().includes('invoices') && pathParameters?.id) {
          result = response(404, { message: 'Not found' });
          break;
        }
        result = response(404, { message: 'Not found' });
        break;
      case 'POST':
        if(path.toLowerCase() === '/invoices') {
          result = await requestUploadUrl(event, userId);
          break;
        }
        result = response(404, { message: 'Not found' });
        break;
      default:
        result = response(404, { message: 'Not found' });
    }

    console.log('[api] response', { requestId, statusCode: result.statusCode });
    return result;
  } catch (err) {
    console.error('[api] unhandled error', { requestId, err });
    return response(500, { message: 'Internal server error' });
  }
};

const register = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  const parsed = registerSchema.safeParse(JSON.parse(event.body ?? '{}'));

  if (!parsed.success) {
    return response(400, { message: 'Validation failed', errors: parsed.error.flatten().fieldErrors });
  }

  const { email, password, name } = parsed.data;

  console.log('[api] registering user', { email });

  const cognitoSignUpCommand: SignUpCommand = new SignUpCommand({
      ClientId: COGNITO_CLIENT_ID,
      Username: email,
      Password: password,
      UserAttributes: [
        { Name: 'email', Value: email },
        { Name: 'name', Value: name },
      ],
    });

  try {
    await cognito.send(cognitoSignUpCommand);
  } catch (err) {
    if (err instanceof Error && err.name === 'UsernameExistsException') {
      return response(409, { message: 'An account with this email already exists.' });
    }
    throw err;
  }

  console.log('[api] verifying email with SES', { email });
  await ses.send(new VerifyEmailIdentityCommand({ EmailAddress: email }));

  console.log('[api] registration complete', { email });
  return response(200, { message: 'Registration successful. Please check your email to confirm your account.' });
};

const login = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  const parsed = loginSchema.safeParse(JSON.parse(event.body ?? '{}'));

  if (!parsed.success) {
    return response(400, { message: 'Validation failed', errors: parsed.error.flatten().fieldErrors });
  }

  const { email, password } = parsed.data;

  console.log('[api] login attempt', { email });

  const result = await cognito.send(new InitiateAuthCommand({
    AuthFlow: 'USER_PASSWORD_AUTH',
    ClientId: COGNITO_CLIENT_ID,
    AuthParameters: { USERNAME: email, PASSWORD: password },
  }));

  const token = result.AuthenticationResult?.IdToken;
  if (!token) {
    return response(401, { message: 'Authentication failed' });
  }

  console.log('[api] login successful', { email });
  return response(200, { token });
};

const listInvoices = async (userId: string): Promise<APIGatewayProxyResult> => {
  console.log('[api] listing invoices', { userId });

  const queryCommand = new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: 'pk = :pk',
      ExpressionAttributeValues: { ':pk': `USER#${userId}` },
    });

  const result = await dynamo.send(queryCommand);

  console.log('[api] invoices fetched', { userId, count: result.Items?.length ?? 0 });
  return response(200, { invoices: result.Items ?? [] });
};

const requestUploadUrl = async (event: APIGatewayProxyEvent, userId: string): Promise<APIGatewayProxyResult> => {
  const body = JSON.parse(event.body ?? '{}');
  const { fileName, contentType } = body;

  if (!fileName || !contentType) {
    return response(400, { message: 'fileName and contentType are required' });
  }

  if (!ALLOWED_CONTENT_TYPES.has(contentType)) {
    return response(400, { message: 'Only PDF and image files are allowed (jpeg, png, tiff, webp)' });
  }

  const invoiceId = randomUUID();
  const key = `uploads/${userId}/${invoiceId}/${fileName}`;

  console.log('[api] generating presigned url', { userId, invoiceId, contentType });

  const uploadUrl = await getSignedUrl(
    s3,
    new PutObjectCommand({ Bucket: BUCKET_NAME, Key: key, ContentType: contentType }),
    { expiresIn: 300 },
  );

  return response(200, { invoiceId, uploadUrl, key });
};

const response = (statusCode: number, body: object): APIGatewayProxyResult => {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
    body: JSON.stringify(body),
  };
};
