import { ProjectsClient } from '@google-cloud/resource-manager';
import { ServiceUsageClient } from '@google-cloud/service-usage';
import { CloudBillingClient } from '@google-cloud/billing';
import { PubSub } from '@google-cloud/pubsub';
import { validateSchema } from './schemaValidation.js';

const client = new ProjectsClient();
const serviceUsageClient = new ServiceUsageClient();
const cloudBillingClient = new CloudBillingClient();

// List of required Google Cloud services that must be enabled for the project
const REQUIRED_SERVICES = [
    'logging.googleapis.com',
    'cloudasset.googleapis.com',
    'servicehealth.googleapis.com'
];

// Schema the incoming Pub/Sub account-request message must satisfy
const MESSAGE_SCHEMA = {
    type: 'array',
    items: {
        type: 'object',
        properties: {
            docId: { type: 'string' },
            cloudID: { type: 'string' },
            cloudName: { type: 'string' },
            envProject: { type: 'string' },
            billingAccount: { type: 'string' },
            services: {
                type: 'array',
                items: { type: 'string' }
            },
            roles: {
                type: 'array',
                items: {
                    type: 'object',
                    properties: {
                        role: { type: 'string' },
                        members: {
                            type: 'array',
                            items: { type: 'string' }
                        }
                    },
                    required: ['role', 'members']
                }
            }
        },
        required: ['docId', 'cloudID', 'cloudName', 'envProject', 'billingAccount', 'roles']
    }
};

/**
 * HTTP entry point (e.g. Cloud Run / Functions) that receives the account
 * request Pub/Sub push message, provisions the requested GCP project and
 * publishes the completion notification.
 *
 * @param {Object} req - Express-style request carrying the Pub/Sub push message.
 * @param {Object} res - Express-style response used to acknowledge the message.
 */
export const getProjectRequest = async (req, res) => {
    const pubsubMessage = req.body?.message;
    if (!pubsubMessage?.data) {
        console.error('Received Pub/Sub message without a data payload');
        return res.status(400).send('Bad Request');
    }

    // Ack the message first so Pub/Sub does not redeliver while we work
    res.status(200).send('OK');

    let data;
    try {
        const decodedMessage = Buffer.from(pubsubMessage.data, 'base64').toString('utf8');
        data = JSON.parse(decodedMessage);
    } catch (error) {
        throw error;
    }

    try {
        validateSchema(data, MESSAGE_SCHEMA);
    } catch (error) {
        throw error;
    }

    // Extracted Pub/Sub message values
    const { docId, cloudID, cloudName, envProject, billingAccount, services, roles: iamRoles } = data[0];

    try {
        const parent = `organizations/${process.env.ORG_ID}`;

        // Check if the project already exists within the organization
        console.log(`Checking if project ${cloudID} exists in parent ${parent}...`);
        const [projects] = await client.searchProjects({
            query: `name:${cloudID} AND parent:${parent}`,
        });

        const existingProject = projects.find(p => p.projectId === cloudID);

        if (existingProject?.state === 'ACTIVE') {
            console.log(`Project ${cloudID} already exists. Skipping project creation...`);
        } else { // Create the requested project and wait for completion
            const [operation] = await client.createProject({
                projectId: cloudID,
                displayName: cloudName,
                parent: parent
            });
            await waitForProjectCreation(operation);
        }

        // Run the post-provisioning steps regardless of creation or existence
        await addBillingAccount(cloudID, billingAccount);
        await enableServicesAPI(cloudID, services);
        await addRoles(cloudID, iamRoles);
        await sendPubSubMessage(cloudID, docId, envProject);
    } catch (error) {
        throw error;
    }
};

/**
 * Polls the long-running project creation operation until it completes
 * (checked once per second, up to maxAttempts times).
 */
async function waitForProjectCreation(operation, maxAttempts = 60) {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            const [operationStatus] = await client.operationsClient.getOperation({ name: operation.name });
            if (operationStatus.done) {
                console.log(`Project creation operation for ${operation.name} completed.`);
                return;
            }
        } catch (pollError) {
            throw pollError;
        }
        console.log(`Waiting for project creation operation ${operation.name} to complete...`);
        await new Promise(resolve => setTimeout(resolve, 1000));
    }
    throw new Error(`Project creation did not complete within ${maxAttempts} seconds`);
}


// Adds the requested IAM bindings to the project and removes the automation service account from roles/owner.
async function addRoles(cloudID, iamRoles) {
    if (!Array.isArray(iamRoles) || iamRoles.length === 0) {
        throw new Error('roles must be a non-empty array of IAM role bindings');
    }

    try {
        const [policy] = await client.getIamPolicy({ resource: `projects/${cloudID}` });
        policy.bindings = policy.bindings || [];

        iamRoles.forEach(({ role: roleName, members }) => {
            if (!Array.isArray(members) || members.length === 0) return;
            policy.bindings.push({
                role: roleName,
                members: members.map(member => `user:${member}`)
            });
            console.log(`Adding ${roleName} for members ${members.join(', ')}...`);
        });

        // Remove the automation service account from roles/owner
        const serviceAccountMember = `serviceAccount:${process.env.SERVICE_ACCOUNT}`;
        policy.bindings = policy.bindings.filter(binding =>
            !(binding.role === 'roles/owner' && binding.members.includes(serviceAccountMember))
        );

        await client.setIamPolicy({
            resource: `projects/${cloudID}`,
            policy: policy,
        });
    } catch (error) {
        throw error;
    }
}

// Enables the requested service APIs on the project.
async function enableServicesAPI(cloudID, services = []) {
    const allServices = [...new Set([...services, ...REQUIRED_SERVICES])];

    for (const serviceName of allServices) {
        try {
            const [apiResponse] = await serviceUsageClient.getService({ name: `projects/${cloudID}/services/${serviceName}` });
            if (apiResponse.state !== 'ENABLED') {
                console.log(`Enabling Service API ${serviceName} for project ${cloudID}...`);
                const [operation] = await serviceUsageClient.enableService({
                    name: `projects/${cloudID}/services/${serviceName}`,
                });
                const [response] = await operation.promise();
                console.log(`Service API ${serviceName} enabled for project ${cloudID}. Response:`, response);
            } else {
                console.log(`Service API ${serviceName} is already enabled for project ${cloudID}...`);
            }
        } catch (error) {
            console.error(`Error enabling service API ${serviceName} for project ${cloudID}:`, error);
            throw error;
        }
    }

    return true;
}

// Attaches the billing account to the project if it is not already linked.
async function addBillingAccount(cloudID, billingAccount) {
    const request = {
        name: `projects/${cloudID}`,
        projectBillingInfo: {
            billingAccountName: `billingAccounts/${billingAccount}`,
        },
    };

    try {
        const [billingInfo] = await cloudBillingClient.getProjectBillingInfo(request);
        console.log(`Billing Account status for ${cloudID}: ${billingInfo.billingEnabled}`);

        if (billingInfo.billingEnabled === false) {
            console.log(`Billing Account ${billingAccount} has not been attached to ${cloudID}. Adding Billing Account...`);
            const [attached] = await cloudBillingClient.updateProjectBillingInfo(request);
            console.log(`Billing Account attached to project ${cloudID}:`, attached);
        } else {
            console.log(`Billing Account ${billingAccount} is already attached to ${cloudID}...`);
        }
        return true;
    } catch (error) {
        throw error;
    }
}

// Publishes the provisioning-completion payload to the notification topic.
async function sendPubSubMessage(cloudID, docId, envProject) {
    const pubsub = new PubSub();
    const topic = pubsub.topic(`projects/${envProject}/topics/${process.env.PROJECT_CREATION_TOPIC}`);

    const payload = JSON.stringify({ docId });
    const messageBuffer = Buffer.from(payload, 'utf8');

    try {
        await topic.publishMessage({ data: messageBuffer });
        console.log('Message has been sent...');
        return true;
    } catch (error) {
        throw error;
    }
}