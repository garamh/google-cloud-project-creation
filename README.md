# Google Cloud Project Creation Template

An HTTP Node.js service that creates Google Cloud projects from Pub/Sub account-request messages. It optionally enables additional APIs, links a billing account, adds IAM role bindings, and publishes a completion notification.
## What it does
The `getProjectRequest` HTTP handler:
1. Reads and base64-decodes a Pub/Sub push message.
2. Validates that the payload is a non-empty array matching the expected schema.
3. Searches for an existing active project under the configured organization.
4. Creates the project when it does not already exist and waits for the creation operation.
5. Links the requested billing account.
6. Enables the requested APIs plus `logging.googleapis.com`, `cloudasset.googleapis.com`, and `servicehealth.googleapis.com`.
7. Adds the requested IAM role bindings.
8. Publishes a completion message containing `docId` to the notification topic.
Existing active projects are reused instead of recreated. Post-provisioning billing, API, and IAM steps still run for existing projects.
## Requirements
- Node.js 18 or newer
- Google Cloud application credentials with permission to:
  - Search and create projects
  - Read and update Cloud Billing project information
  - Enable service APIs
  - Get and set project IAM policies
  - Publish Pub/Sub messages
- A Pub/Sub push subscription targeting the HTTP handler
## Configuration
Set these environment variables on the HTTP service:
| Variable | Description |
| --- | --- |
| `ORG_ID` | Numeric Google Cloud organization ID used as the project parent, for example `123456789012`. |
| `SERVICE_ACCOUNT` | Automation service account email. This account is removed from an existing `roles/owner` binding. |
| `PROJECT_CREATION_TOPIC` | Pub/Sub topic ID for completion notifications. The topic must exist in `envProject`. |
The service also uses Application Default Credentials for Google Cloud API authentication.
## Run locally
Install dependencies and start the HTTP entry point:
```bash
npm install
npm start
```
`npm start` runs `node index.js`.
This repository exports `getProjectRequest` but does not start an HTTP server itself. Run it from a Google Cloud HTTP runtime such as Cloud Run or Cloud Functions, or add a local HTTP adapter before the function call.
## Pub/Sub request format
Pub/Sub delivers the JSON payload in the push message's base64-encoded `data` field. After decoding, the payload must be a non-empty array containing this object:
```json
[
  {
    "docId": "document-123",
    "cloudID": "example-project-123",
    "cloudName": "Example Project",
    "envProject": "notification-project",
    "billingAccount": "012345-6789AB-CDEF12",
    "services": [
      "compute.googleapis.com",
      "container.googleapis.com"
    ],
    "roles": [
      {
        "role": "roles/viewer",
        "members": [
          "person@example.com"
        ]
      }
    ]
  }
]
```
Required fields:
- `docId`
- `cloudID`
- `cloudName`
- `envProject`
- `billingAccount`
- `roles`
`services` is optional. Each IAM `role` binding requires a `role` and a non-empty `members` array. Member email addresses are stored as `user:<email>` in the project IAM policy.
The handler publishes a completion payload to:
```text
projects/<envProject>/topics/<PROJECT_CREATION_TOPIC>
```
The notification payload is:
```json
{
  "docId": "<docId>"
}
```
## IAM behavior
For each role binding in the request, the handler adds the binding to the project's current IAM policy. It also filters out members where both conditions are true:
- The role is `roles/owner`
- The member is `serviceAccount:<SERVICE_ACCOUNT>`
This prevents the automation service account from remaining in the owner role.
## Test publishing
`publish-test-message.js` publishes a real project-creation request to a Pub/Sub topic. It requires explicit confirmation and separate environment variables:
| Variable | Required | Description |
| --- | --- | --- |
| `CONFIRM_PROJECT_CREATION` | Yes | Must be exactly `true`. |
| `PUBSUB_PROJECT_ID` | Yes | Project containing the request topic. |
| `PUBSUB_TOPIC_ID` | Yes | Pub/Sub topic ID to publish to. |
| `DOC_ID` | Yes | Document ID returned in the completion message. |
| `CLOUD_ID` | Yes | Project ID to create or reuse. |
| `CLOUD_NAME` | Yes | Project display name. |
| `ENV_PROJECT` | Yes | Project that hosts `PROJECT_CREATION_TOPIC`. |
| `BILLING_ACCOUNT` | Yes | Billing account ID without the `billingAccounts/` prefix. |
| `IAM_ROLE` | Yes | IAM role to grant, for example `roles/viewer`. |
| `IAM_MEMBERS` | Yes | Comma-separated email addresses. |
| `SERVICES` | No | Comma-separated additional service API IDs. |
Example:
```bash
export CONFIRM_PROJECT_CREATION=true
export PUBSUB_PROJECT_ID=my-request-project
export PUBSUB_TOPIC_ID=project-requests
export DOC_ID=document-123
export CLOUD_ID=my-new-project-123
export CLOUD_NAME="My New Project"
export ENV_PROJECT=my-notification-project
export BILLING_ACCOUNT=012345-6789AB-CDEF12
export IAM_ROLE=roles/viewer
export IAM_MEMBERS=person@example.com,team-member@example.com
export SERVICES=compute.googleapis.com,container.googleapis.com
node publish-test-message.js
```
## Dependencies
The service uses:
- `@google-cloud/resource-manager`
- `@google-cloud/service-usage`
- `@google-cloud/billing`
- `@google-cloud/pubsub`
- `jsonschema`
