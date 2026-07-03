# invoice-iq

Serverless invoice processing pipeline for software company accounting teams, built on AWS.

Upload an invoice → S3 → SQS → Lambda extracts fields via Textract → rule-based categorization/anomaly detection → DynamoDB → SES notification.

## Architecture

- **S3** — invoice uploads (`uploads/{userId}/{invoiceId}/{fileName}`)
- **SQS** — decouples upload events from processing
- **Lambda (processor)** — Textract extraction, rule-based insights, DynamoDB write, SES notification
- **Lambda (api)** — Cognito-backed registration/login, presigned upload URLs, invoice listing
- **DynamoDB** — stores extracted invoice data and insights
- **Cognito** — user auth
- **SES** — success/failure email notifications

## Upload restrictions

- **Single-page documents only.** Textract's synchronous `AnalyzeDocument` API (used here) only supports single-page PDF/TIFF input. Multi-page PDFs will fail with `UnsupportedDocumentException`. Processing multi-page invoices would require switching to Textract's asynchronous API (`StartDocumentAnalysis` + SNS callback), which isn't implemented.
- **Max file size: 10MB.** Larger files are rejected before processing.
- **Supported content types:** `application/pdf`, `image/jpeg`, `image/png`, `image/tiff`, `image/webp`. Note: Textract does not actually support WEBP in any mode — uploading a WEBP file will fail at the Textract call despite being accepted by the upload API.
- **Category detection is keyword-based**, not AI-driven (see [Design notes](#design-notes)). Vendors not in the keyword list will be categorized as `Uncategorized`.

## Design notes

Invoice insights (category, summary, anomaly detection) are generated with deterministic rule-based logic in [`jobs/src/invoice-processor.ts`](jobs/src/invoice-processor.ts), not an LLM. This was originally built on Amazon Bedrock, but was replaced due to new-AWS-account restrictions blocking Bedrock model invocation.

## Deploying

1. Build both Lambda packages:
   ```
   cd jobs && npm run build
   cd ../api && npm run build
   ```
2. Review the CDK diff before touching anything live:
   ```
   cd ../infrastructure
   npm run diff
   ```
3. Deploy. This requires a **verified SES sender identity** — pass its address as the `FromEmail` parameter:
   ```
   npm run deploy -- --parameters FromEmail=you@example.com
   ```
4. Grab the stack outputs (`ApiUrl`, `UserPoolId`, `UserPoolClientId`) for testing:
   ```
   aws cloudformation describe-stacks --stack-name InvoiceIqStack --query "Stacks[0].Outputs"
   ```

## Testing with Postman

### Cognito confirm-user tweak

There is no `/confirm` API route. Cognito requires a new sign-up to be confirmed before it can log in, so after registering, confirm the user manually via AWS CLI before attempting to log in:

```
aws cognito-idp admin-confirm-sign-up --user-pool-id <UserPoolId> --username you@example.com
```

If SES is still in sandbox mode, also click the verification link sent to that email — the recipient must be verified too, or later notification emails will silently fail to send.

### Requests

1. **Register** — `POST {{ApiUrl}}register`
   Body (raw JSON):
   ```json
   { "email": "you@example.com", "password": "Password123", "name": "Test User" }
   ```

2. **Confirm the user** — run the `admin-confirm-sign-up` command above.

3. **Login** — `POST {{ApiUrl}}login`
   Body (raw JSON):
   ```json
   { "email": "you@example.com", "password": "Password123" }
   ```
   Returns `{ "token": "<IdToken>" }`. Save it as a Postman environment variable, e.g. `{{idToken}}`.

4. **Request an upload URL** — `POST {{ApiUrl}}invoices`
   Headers: `Authorization: {{idToken}}` (the raw ID token — API Gateway's Cognito authorizer does **not** expect a `Bearer` prefix)
   Body (raw JSON):
   ```json
   { "fileName": "invoice.pdf", "contentType": "application/pdf" }
   ```
   Returns `{ "invoiceId": ..., "uploadUrl": ..., "key": ... }`.

5. **Upload the file** — `PUT {{uploadUrl}}` (from step 4's response)
   Headers: `Content-Type: application/pdf`
   Body: `binary` → select the file (must be a single-page document — see [Upload restrictions](#upload-restrictions))

6. **Verify it processed**
   - CloudWatch Logs → `InvoiceProcessor` Lambda → look for `[textract]` → `[insights]` → `[dynamo]` → `[ses]` log lines
   - `GET {{ApiUrl}}invoices` with `Authorization: {{idToken}}` to see the stored result
   - Check the registered inbox for the SES notification email
