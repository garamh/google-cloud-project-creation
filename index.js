import { CloudBillingClient } from '@google-cloud/billing';
import { PubSub } from '@google-cloud/pubsub';
import { ProjectsClient } from '@google-cloud/resource-manager';
import { ServiceUsageClient } from '@google-cloud/service-usage';
import { validateSchema } from './schemaValidation.js';

const REQUIRED_SERVICES = [
    'logging.googleapis.com',
    'cloudasset.googleapis.com',
    'servicehealth.googleapis.com'
];

const MESSAGE_SCHEMA = {
    type: 'array',
    minItems: 1,
    items: {
        type: 'object',
        properties: {
            docId: { type: 'string', minLength: 1 },
            cloudID: { type: 'string', minLength: 1 },
            cloudName: { type: 'string', minLength: 1 },
            envProject: { type: 'string', minLength: 1 },
            billingAccount: { type: 'string', minLength: 1 },
            services: {
                type: 'array',
                items: { type: 'string', minLength: 1 }
            },
            roles: {
                type: 'array',
                minItems: 1,
                items: {
                    type: 'object',
                    properties: {
                        role: { type: 'string', minLength: 1 },
                        members: {
                            type: 'array',
                            minItems: 1,
                            items: { type: 'string', minLength: 1 }
                        }
                    },
                    required: ['role', 'members']
                }
            }
        },
        required: [
            'docId',
            'cloudID',
            'cloudName',
            'envProject',
            'billingAccount',
            'roles'
        ]
    }
};

const delay = milliseconds =>
    new Promise(resolve => setTimeout(resolve, milliseconds));

function decodeMessage(message) {
    if (typeof message?.data !== 'string' || message.data.length === 0) {
        throw new TypeError('Pub/Sub message must contain base64-encoded data.');
    }

    let decoded;
    try {
        decoded = Buffer.from(message.data, 'base64').toString('utf8');
        const canonical = Buffer.from(decoded, 'utf8').toString('base64').replace(/=+$/, '');
        if (canonical !== message.data.replace(/=+$/, '')) {
            throw new Error('Invalid base64 encoding.');
        }
        return JSON.parse(decoded);
    } catch (error) {
        throw new TypeError('Pub/Sub message data must be valid base64-encoded JSON.', {
            cause: error
        });
    }
}

function validateEnvironment(env) {
    const errors = [];
    if (!/^\d+$/.test(env.ORG_ID ?? '')) {
        errors.push('ORG_ID must be a numeric Google Cloud organization ID.');
    }
    if (!env.SERVICE_ACCOUNT?.trim()) {
        errors.push('SERVICE_ACCOUNT must be set to the automation service account email.');
    }
    if (!env.PROJECT_CREATION_TOPIC?.trim()) {
        errors.push('PROJECT_CREATION_TOPIC must be set to a Pub/Sub topic ID.');
    }
    if (errors.length > 0) {
        throw new Error(errors.join(' '));
    }
}

/**
 * Create an HTTP handler for Pub/Sub push requests.
 *
 * Clients and environment are injectable so request handling can be tested
 * without making Google Cloud API calls.
 */
export function createProjectRequestHandler({
    projectsClient,
    serviceUsageClient,
    cloudBillingClient,
    pubsubFactory = options => new PubSub(options),
    env = process.env,
    logger = console,
    sleep = delay,
    maxAttempts = 60,
    pollIntervalMs = 1000
} = {}) {
    return async function getProjectRequest(req, res) {
        let accountRequest;
        try {
            const data = decodeMessage(req.body?.message);
            validateSchema(data, MESSAGE_SCHEMA);
            accountRequest = data[0];
            validateEnvironment(env);
        } catch (error) {
            logger.warn('Rejected invalid project request:', error.message);
            return res.status(400).send('Invalid project request');
        }

        try {
            await provisionProject(accountRequest, {
                projectsClient: projectsClient ?? new ProjectsClient(),
                serviceUsageClient: serviceUsageClient ?? new ServiceUsageClient(),
                cloudBillingClient: cloudBillingClient ?? new CloudBillingClient(),
                pubsubFactory,
                env,
                logger,
                sleep,
                maxAttempts,
                pollIntervalMs
            });
            return res.status(200).send('OK');
        } catch (error) {
            logger.error('Project provisioning failed:', error);
            return res.status(500).send('Project provisioning failed');
        }
    };
}

async function provisionProject(
    { docId, cloudID, cloudName, envProject, billingAccount, services = [], roles },
    dependencies
) {
    const {
        projectsClient,
        serviceUsageClient,
        cloudBillingClient,
        pubsubFactory,
        env,
        logger,
        sleep,
        maxAttempts,
        pollIntervalMs
    } = dependencies;
    const parent = `organizations/${env.ORG_ID}`;

    logger.info(`Checking if project ${cloudID} exists in parent ${parent}...`);
    const [projects] = await projectsClient.searchProjects({
        query: `id:${cloudID} AND parent:${parent}`
    });
    const existingProject = projects.find(project => project.projectId === cloudID);

    if (existingProject?.state === 'ACTIVE') {
        logger.info(`Project ${cloudID} already exists. Reusing it.`);
    } else if (existingProject) {
        throw new Error(
            `Project ${cloudID} already exists in state ${existingProject.state}.`
        );
    } else {
        const [operation] = await projectsClient.createProject({
            projectId: cloudID,
            displayName: cloudName,
            parent
        });
        await waitForProjectCreation(
            projectsClient,
            operation,
            { maxAttempts, pollIntervalMs, sleep, logger }
        );
    }

    await addBillingAccount(cloudID, billingAccount, cloudBillingClient, logger);
    await enableServices(cloudID, services, serviceUsageClient, logger);
    await addRoles(cloudID, roles, projectsClient, env.SERVICE_ACCOUNT, logger);

    const topic = pubsubFactory().topic(
        `projects/${envProject}/topics/${env.PROJECT_CREATION_TOPIC}`
    );
    await topic.publishMessage({
        data: Buffer.from(JSON.stringify({ docId }), 'utf8')
    });
    logger.info('Provisioning completion notification published.');
}

async function waitForProjectCreation(
    projectsClient,
    operation,
    { maxAttempts, pollIntervalMs, sleep, logger }
) {
    if (!operation?.name) {
        throw new Error('Project creation returned an operation without a name.');
    }

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const [operationStatus] = await projectsClient.operationsClient.getOperation({
            name: operation.name
        });
        if (operationStatus.done) {
            if (operationStatus.error) {
                throw new Error(
                    `Project creation operation failed: ${JSON.stringify(operationStatus.error)}`
                );
            }
            logger.info(`Project creation operation ${operation.name} completed.`);
            return;
        }
        if (attempt < maxAttempts) {
            await sleep(pollIntervalMs);
        }
    }
    throw new Error(
        `Project creation did not complete within ${maxAttempts} polling attempts.`
    );
}

async function addRoles(cloudID, iamRoles, projectsClient, serviceAccount, logger) {
    if (!Array.isArray(iamRoles) || iamRoles.length === 0) {
        throw new Error('roles must be a non-empty array of IAM role bindings');
    }

    const resource = `projects/${cloudID}`;
    const [policy] = await projectsClient.getIamPolicy({ resource });
    const bindings = policy.bindings ?? [];

    for (const { role, members } of iamRoles) {
        const binding = bindings.find(existing => existing.role === role);
        if (binding) {
            binding.members = [...new Set([
                ...(binding.members ?? []),
                ...members.map(member => `user:${member}`)
            ])];
        } else {
            bindings.push({
                role,
                members: [...new Set(members.map(member => `user:${member}`))]
            });
        }
        logger.info(`Adding ${role} for members ${members.join(', ')}...`);
    }

    const automationMember = `serviceAccount:${serviceAccount}`;
    policy.bindings = bindings
        .map(binding => ({
            ...binding,
            members: binding.role === 'roles/owner'
                ? (binding.members ?? []).filter(member => member !== automationMember)
                : binding.members ?? []
        }))
        .filter(binding => binding.members.length > 0);

    await projectsClient.setIamPolicy({ resource, policy });
}

async function enableServices(cloudID, requestedServices, serviceUsageClient, logger) {
    const services = [...new Set([...requestedServices, ...REQUIRED_SERVICES])];
    for (const serviceName of services) {
        const name = `projects/${cloudID}/services/${serviceName}`;
        const [service] = await serviceUsageClient.getService({ name });
        if (service.state === 'ENABLED') {
            logger.info(`Service API ${serviceName} is already enabled.`);
            continue;
        }

        logger.info(`Enabling Service API ${serviceName} for project ${cloudID}...`);
        const [operation] = await serviceUsageClient.enableService({ name });
        const [response] = await operation.promise();
        logger.info(`Service API ${serviceName} enabled.`, response);
    }
}

async function addBillingAccount(
    cloudID,
    billingAccount,
    cloudBillingClient,
    logger
) {
    const request = {
        name: `projects/${cloudID}`,
        projectBillingInfo: {
            billingAccountName: `billingAccounts/${billingAccount}`
        }
    };
    const [billingInfo] = await cloudBillingClient.getProjectBillingInfo(request);
    logger.info(
        `Billing account status for ${cloudID}: ${billingInfo.billingEnabled}`
    );

    if (
        !billingInfo.billingEnabled
        || billingInfo.billingAccountName !== request.projectBillingInfo.billingAccountName
    ) {
        const [attached] = await cloudBillingClient.updateProjectBillingInfo(request);
        logger.info(`Billing account attached to project ${cloudID}.`, attached);
    }
}

export const getProjectRequest = createProjectRequestHandler();
