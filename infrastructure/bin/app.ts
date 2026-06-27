#!/usr/bin/env node
import 'source-map-support/register';
import * as cdk from 'aws-cdk-lib';
import { InvoiceIqStack } from '../lib/invoice-iq-stack';

const app = new cdk.App();

new InvoiceIqStack(app, 'InvoiceIqStack', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
