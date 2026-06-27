import * as cdk from 'aws-cdk-lib';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import * as path from 'path';

interface ApiConstructProps {
  bucket: s3.Bucket;
  table: dynamodb.Table;
  userPool: cognito.UserPool;
  userPoolClient: cognito.UserPoolClient;
}

export class ApiConstruct extends Construct {
  public readonly apiUrl: string;

  constructor(scope: Construct, id: string, props: ApiConstructProps) {
    super(scope, id);

    const { bucket, table, userPool, userPoolClient } = props;

    const apiLambda = new lambda.Function(this, 'ApiLambda', {
      runtime: lambda.Runtime.NODEJS_24_X,
      handler: 'handler.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../../../api/dist')),
      timeout: cdk.Duration.seconds(30),
      tracing: lambda.Tracing.ACTIVE,
      environment: {
        TABLE_NAME: table.tableName,
        BUCKET_NAME: bucket.bucketName,
        COGNITO_CLIENT_ID: userPoolClient.userPoolClientId,
      },
    });

    apiLambda.addToRolePolicy(new iam.PolicyStatement({
      actions: ['s3:PutObject'],
      resources: [`${bucket.bucketArn}/uploads/*`],
    }));

    apiLambda.addToRolePolicy(new iam.PolicyStatement({
      actions: ['dynamodb:Query'],
      resources: [table.tableArn],
    }));

    apiLambda.addToRolePolicy(new iam.PolicyStatement({
      actions: ['cognito-idp:SignUp', 'cognito-idp:InitiateAuth'],
      resources: [userPool.userPoolArn],
    }));

    apiLambda.addToRolePolicy(new iam.PolicyStatement({
      actions: ['ses:VerifyEmailIdentity'],
      resources: ['*'],
    }));

    const api = new apigateway.RestApi(this, 'InvoiceApi', {
      restApiName: 'invoice-iq-api',
      deployOptions: { tracingEnabled: true },
      defaultCorsPreflightOptions: {
        allowOrigins: apigateway.Cors.ALL_ORIGINS,
        allowMethods: apigateway.Cors.ALL_METHODS,
      },
    });

    const cognitoAuthorizer = new apigateway.CognitoUserPoolsAuthorizer(this, 'CognitoAuthorizer', {
      cognitoUserPools: [userPool],
    });

    const withAuth: apigateway.MethodOptions = {
      authorizer: cognitoAuthorizer,
      authorizationType: apigateway.AuthorizationType.COGNITO,
    };

    const lambdaIntegration = new apigateway.LambdaIntegration(apiLambda);

    api.root.addResource('register').addMethod('POST', lambdaIntegration);
    api.root.addResource('login').addMethod('POST', lambdaIntegration);

    const invoicesResource = api.root.addResource('invoices');
    invoicesResource.addMethod('GET', lambdaIntegration, withAuth);
    invoicesResource.addMethod('POST', lambdaIntegration, withAuth);
    invoicesResource.addResource('{id}').addMethod('GET', lambdaIntegration, withAuth);

    this.apiUrl = api.url;
  }
}
