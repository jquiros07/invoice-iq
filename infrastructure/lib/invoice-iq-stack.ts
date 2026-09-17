import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { StorageConstruct } from './constructs/storage';
import { CognitoConstruct } from './constructs/cognito';
import { ProcessorConstruct } from './constructs/processor';
import { ApiConstruct } from './constructs/api';

export class InvoiceIqStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const fromEmailParam = new cdk.CfnParameter(this, 'FromEmail', {
      type: 'String',
      description: 'SES-verified email address for sending invoice notifications',
    });

    const fromEmail = fromEmailParam.valueAsString;

    const geminiApiKeyParam = new cdk.CfnParameter(this, 'GeminiApiKey', {
      type: 'String',
      description: 'API key for the Gemini API, used to generate invoice insights',
      noEcho: true,
    });

    const geminiApiKey = geminiApiKeyParam.valueAsString;

    const storage = new StorageConstruct(this, 'Storage');

    const auth = new CognitoConstruct(this, 'Auth', { fromEmail });

    new ProcessorConstruct(this, 'Processor', {
      bucket: storage.bucket,
      queue: storage.queue,
      table: storage.table,
      userPool: auth.userPool,
      fromEmail,
      maxReceiveCount: storage.maxReceiveCount,
      geminiApiKey,
    });

    const api = new ApiConstruct(this, 'Api', {
      bucket: storage.bucket,
      table: storage.table,
      userPool: auth.userPool,
      userPoolClient: auth.userPoolClient,
    });

    new cdk.CfnOutput(this, 'ApiUrl', { value: api.apiUrl });
    new cdk.CfnOutput(this, 'UserPoolId', { value: auth.userPool.userPoolId });
    new cdk.CfnOutput(this, 'UserPoolClientId', { value: auth.userPoolClient.userPoolClientId });
  }
}
