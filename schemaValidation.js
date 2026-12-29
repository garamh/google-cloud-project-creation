import { Validator } from 'jsonschema';

/**
 * Validate data against a JSON Schema.
 * @throws {TypeError} when data does not satisfy the schema.
 */
export function validateSchema(data, schema) {
    const result = new Validator().validate(data, schema);
    if (result.errors.length > 0) {
        const details = result.errors
            .map(error => `${error.property || 'data'}: ${error.message}`)
            .join('; ');
        throw new TypeError(`Invalid message format: ${details}`);
    }
}
