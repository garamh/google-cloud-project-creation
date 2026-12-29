// Publishes a test project-creation request to a Pub/Sub topic for testing purposes.
function requiredEnv(name) {
    const value = process.env[name]?.trim();
    if (!value) {
        throw new Error(`Set the ${name} environment variable.`);
    }
    return value;
}

// Test project creation via Pub/Sub message
async function main() {
    if (process.env.CONFIRM_PROJECT_CREATION !== 'true') {
        throw new Error(
            'This message can create a real GCP project. Set CONFIRM_PROJECT_CREATION=true to publish it.'
        );
    }

    const members = requiredEnv('IAM_MEMBERS')
        .split(',')
        .map(member => member.trim())
        .filter(Boolean);
    if (members.length === 0) {
        throw new Error('IAM_MEMBERS must contain at least one email address.');
    }

    const services = (process.env.SERVICES || '')
        .split(',')
        .map(service => service.trim())
        .filter(Boolean);

    const payload = [{
        docId: requiredEnv('DOC_ID'),
        cloudID: requiredEnv('CLOUD_ID'),
        cloudName: requiredEnv('CLOUD_NAME'),
        envProject: requiredEnv('ENV_PROJECT'),
        billingAccount: requiredEnv('BILLING_ACCOUNT'),
        services,
        roles: [{
            role: requiredEnv('IAM_ROLE'),
            members
        }]
    }];

    const projectId = requiredEnv('PUBSUB_PROJECT_ID');
    const topicId = requiredEnv('PUBSUB_TOPIC_ID');
    const { PubSub } = await import('@google-cloud/pubsub');
    const pubsub = new PubSub({ projectId });
    const topic = pubsub.topic(topicId);
    const messageId = await topic.publishMessage({
        data: Buffer.from(JSON.stringify(payload), 'utf8')
    });

    console.log(`Published project-creation request. Pub/Sub message ID: ${messageId}`);
}

// Executes the main function and handles any errors that occur during execution.
main().catch(error => {
    console.error('Failed to publish project-creation request:', error.message);
    process.exitCode = 1;
});
