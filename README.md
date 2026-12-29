# Google Cloud Project Creation Template

An HTTP Node.js handler that provisions Google Cloud projects from Pub/Sub
push requests. It enables APIs, links billing, applies IAM role bindings, and
publishes a completion notification.
## What it does
The `getProjectRequest` HTTP handler:
1. Reads and validates the base64-encoded Pub/Sub push message.
2. Checks required deployment configuration before making Google Cloud API calls.
3. Searches for an existing project under the configured organization.
4. Reuses an active project, rejects an existing non-active project, or creates
   the project and waits for its operation to finish.
5. Links the requested billing account.
6. Enables the requested APIs plus `logging.googleapis.com`, `cloudasset.googleapis.com`, and `servicehealth.googleapis.com`.
7. Merges requested IAM members into existing role bindings without dropping
   current members or duplicating requested members.
8. Removes the automation service account from `roles/owner`.
9. Publishes a completion message containing `docId` to the notification topic.

Existing active projects are reused; billing, API, and IAM setup still runs.
The handler returns HTTP 200 only after all provisioning and notification steps
succeed. Invalid requests receive HTTP 400. Provisioning failures receive HTTP
500 so Pub/Sub can retry delivery.
## Requirements
- Node.js 22 or newer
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
Install dependencies and run the local checks:
```bash
npm ci
npm test
npm run check
```
The handler uses the Functions Framework HTTP adapter. Start it locally with
`npm start`; it listens on `PORT` (8080 by default). Set `ORG_ID`,
`SERVICE_ACCOUNT`, and `PROJECT_CREATION_TOPIC` before sending requests. Google
Cloud API credentials are supplied through Application Default Credentials.

## Docker

Build and run the HTTP service in a container:
```bash
docker build -t project-creation:local .
docker run --rm -p 8080:8080 \
  -e ORG_ID=123456789012 \
  -e SERVICE_ACCOUNT=automation@example.iam.gserviceaccount.com \
  -e PROJECT_CREATION_TOPIC=project-created \
  -e GOOGLE_APPLICATION_CREDENTIALS=/var/secrets/google/adc.json \
  -v /absolute/path/to/adc.json:/var/secrets/google/adc.json:ro \
  project-creation:local
```
For local testing, mount credentials rather than copying them into the image.
In Cloud Run, use an attached runtime service account and omit the credential
file mount.

## Cloud Build

`cloudbuild.yaml` runs `npm ci`, the tests, and syntax checks, then builds and
pushes the image tagged with the Cloud Build ID to Artifact Registry. Create
the Docker repository first and grant the Cloud Build service account the
Artifact Registry Writer role on it:
```bash
gcloud artifacts repositories create project-creation \
  --repository-format=docker \
  --location=us-central1
gcloud builds submit \
  --config=cloudbuild.yaml \
  --substitutions=_REGION=us-central1,_AR_REPOSITORY=project-creation,_IMAGE_NAME=project-creation
```
The build submits an image only; it does not deploy or change a Cloud Run
service. Deploy the resulting Artifact Registry image separately, configuring
the runtime service account and the required environment variables.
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
`services` is optional. Each IAM `role` binding requires a `role` and a non-empty `members` array.
Member email addresses are stored as `user:<email>` in the project IAM policy.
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
For each role binding in the request, the handler merges members into the
project's current IAM policy and preserves its policy etag. It also filters
out members where both conditions are true:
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
## Development

`npm test` runs the built-in Node.js test suite, including handler tests with
injected API clients. `npm run check` checks JavaScript syntax without making
Google Cloud API calls.

Runtime dependencies are installed with `npm install` and recorded in
`package-lock.json`. The service uses the Google Cloud Resource Manager,
Service Usage, Cloud Billing, and Pub/Sub clients, plus `jsonschema`.
