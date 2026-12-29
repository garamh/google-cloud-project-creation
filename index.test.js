import assert from 'node:assert/strict';
import test from 'node:test';
import { createProjectRequestHandler } from './index.js';

const environment = {
    ORG_ID: '123456789012',
    SERVICE_ACCOUNT: 'automation@example.iam.gserviceaccount.com',
    PROJECT_CREATION_TOPIC: 'project-created'
};

function request(payload) {
    return {
        body: {
            message: {
                data: Buffer.from(JSON.stringify(payload)).toString('base64')
            }
        }
    };
}

function response() {
    return {
        statusCode: undefined,
        body: undefined,
        status(code) {
            this.statusCode = code;
            return this;
        },
        send(body) {
            this.body = body;
            return this;
        }
    };
}

function accountRequest(overrides = {}) {
    return [{
        docId: 'document-1',
        cloudID: 'project-123',
        cloudName: 'Example Project',
        envProject: 'notifications-project',
        billingAccount: '012345-6789AB-CDEF12',
        services: ['compute.googleapis.com'],
        roles: [
            { role: 'roles/viewer', members: ['person@example.com'] },
            { role: 'roles/owner', members: ['owner@example.com'] }
        ],
        ...overrides
    }];
}

function silentLogger() {
    return { info() {}, warn() {}, error() {} };
}

test('rejects invalid Pub/Sub JSON without acknowledging it as success', async () => {
    const handler = createProjectRequestHandler({
        env: environment,
        logger: silentLogger()
    });
    const res = response();
    await handler({ body: { message: { data: 'not-json' } } }, res);

    assert.equal(res.statusCode, 400);
    assert.equal(res.body, 'Invalid project request');
});

test('acknowledges only after project setup and notification succeed', async () => {
    let policyRequest;
    let publishedMessage;
    let projectCreationCalled = false;
    const handler = createProjectRequestHandler({
        projectsClient: {
            async searchProjects() {
                return [[{ projectId: 'project-123', state: 'ACTIVE' }]];
            },
            async createProject() {
                projectCreationCalled = true;
            },
            async getIamPolicy() {
                return [{
                    etag: 'version-1',
                    bindings: [
                        {
                            role: 'roles/viewer',
                            members: ['user:existing@example.com']
                        },
                        {
                            role: 'roles/owner',
                            members: [
                                'serviceAccount:automation@example.iam.gserviceaccount.com',
                                'user:owner@example.com'
                            ]
                        }
                    ]
                }];
            },
            async setIamPolicy(requestData) {
                policyRequest = requestData;
            }
        },
        serviceUsageClient: {
            async getService() {
                return [{ state: 'ENABLED' }];
            }
        },
        cloudBillingClient: {
            async getProjectBillingInfo() {
                return [{
                    billingEnabled: true,
                    billingAccountName: 'billingAccounts/012345-6789AB-CDEF12'
                }];
            },
            async updateProjectBillingInfo() {
                assert.fail('Expected matching billing account to remain unchanged.');
            }
        },
        pubsubFactory: () => ({
            topic(name) {
                assert.equal(
                    name,
                    'projects/notifications-project/topics/project-created'
                );
                return {
                    async publishMessage(message) {
                        publishedMessage = JSON.parse(message.data.toString('utf8'));
                    }
                };
            }
        }),
        env: environment,
        logger: silentLogger()
    });
    const res = response();

    await handler(request(accountRequest()), res);

    assert.equal(res.statusCode, 200);
    assert.equal(projectCreationCalled, false);
    assert.deepEqual(publishedMessage, { docId: 'document-1' });
    assert.deepEqual(policyRequest.policy.bindings, [
        {
            role: 'roles/viewer',
            members: ['user:existing@example.com', 'user:person@example.com']
        },
        {
            role: 'roles/owner',
            members: ['user:owner@example.com']
        }
    ]);
    assert.equal(policyRequest.policy.etag, 'version-1');
});

test('returns a retryable failure response when provisioning fails', async () => {
    const handler = createProjectRequestHandler({
        projectsClient: {
            async searchProjects() {
                throw new Error('temporary API failure');
            }
        },
        serviceUsageClient: {},
        cloudBillingClient: {},
        pubsubFactory: () => ({}),
        env: environment,
        logger: silentLogger()
    });
    const res = response();

    await handler(request(accountRequest()), res);

    assert.equal(res.statusCode, 500);
    assert.equal(res.body, 'Project provisioning failed');
});

test('rejects missing deployment configuration before calling cloud APIs', async () => {
    let apiCalled = false;
    const handler = createProjectRequestHandler({
        projectsClient: {
            async searchProjects() {
                apiCalled = true;
            }
        },
        env: {},
        logger: silentLogger()
    });
    const res = response();

    await handler(request(accountRequest()), res);

    assert.equal(res.statusCode, 400);
    assert.equal(apiCalled, false);
});
