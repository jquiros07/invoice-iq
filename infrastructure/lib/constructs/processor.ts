import * as cdk from 'aws-cdk-lib';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaEventSources from 'aws-cdk-lib/aws-lambda-event-sources';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import * as path from 'path';

interface ProcessorConstructProps {
  bucket: s3.Bucket;
  queue: sqs.Queue;
  table: dynamodb.Table;
  userPool: cognito.UserPool;
  fromEmail: string;
}

export class ProcessorConstruct extends Construct {
  constructor(scope: Construct, id: string, props: ProcessorConstructProps) {
    super(scope, id);

    const { bucket, queue, table, userPool, fromEmail } = props;

    const processorLambda = new lambda.Function(this, 'InvoiceProcessor', {
      runtime: lambda.Runtime.NODEJS_24_X,
      handler: 'invoice-processor.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../../../jobs/dist')),
      timeout: cdk.Duration.seconds(60),
      environment: {
        TABLE_NAME: table.tableName,
        FROM_EMAIL: fromEmail,
        USER_POOL_ID: userPool.userPoolId,
      },
    });

    processorLambda.addEventSource(
      new lambdaEventSources.SqsEventSource(queue, { batchSize: 1 }),
    );

    processorLambda.addToRolePolicy(new iam.PolicyStatement({
      actions: ['s3:GetObject', 's3:HeadObject'],
      resources: [`${bucket.bucketArn}/uploads/*`],
    }));

    processorLambda.addToRolePolicy(new iam.PolicyStatement({
      actions: ['dynamodb:PutItem', 'dynamodb:GetItem'],
      resources: [table.tableArn],
    }));

    processorLambda.addToRolePolicy(new iam.PolicyStatement({
      actions: ['textract:AnalyzeDocument'],
      resources: ['*'],
    }));

    processorLambda.addToRolePolicy(new iam.PolicyStatement({
      actions: ['bedrock:InvokeModel'],
      resources: [`arn:aws:bedrock:*::foundation-model/amazon.nova-lite-v1:0`],
    }));

    processorLambda.addToRolePolicy(new iam.PolicyStatement({
      actions: ['ses:SendEmail'],
      resources: ['*'],
    }));

    processorLambda.addToRolePolicy(new iam.PolicyStatement({
      actions: ['cognito-idp:AdminGetUser'],
      resources: [userPool.userPoolArn],
    }));
  }
}
