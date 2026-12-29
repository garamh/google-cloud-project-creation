import { Validator } from 'jsonschema';

/**
 * Validates a decoded Pub/Sub payload against the provided JSON Schema.
 * Throws when the payload is not a non-empty array of valid items.
 */
export function validateSchema(data, schema) {
    if (!Array.isArray(data) || data.length === 0) {
        console.error('Error: Received empty data array');
        throw new Error('Data must be a non-empty array');
    }

    const v = new Validator();
    const validationResult = v.validate(data, schema);

    if (validationResult.errors.length > 0) {
        console.error('Validation errors:', validationResult.errors);
        throw new Error('Invalid message format');
    }
}