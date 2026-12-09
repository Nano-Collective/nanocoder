import type {Session, SessionMetadata} from '@/session/session-manager';
import {isObject} from '@/utils/type-helpers';

/** Keys `SessionMetadata` declares as non-optional. Derived from the interface
 * so a new required field cannot be forgotten here: the record below has to
 * gain an entry or this file stops compiling. */
type RequiredMetadataKey = {
	[K in keyof SessionMetadata]-?: undefined extends SessionMetadata[K]
		? never
		: K;
}[keyof SessionMetadata];

/** One predicate per required `SessionMetadata` field. Exhaustive by type, so
 * adding a required field to the interface is a compile error until it is
 * validated here — previously the new field was simply never checked. */
const metadataFieldChecks: {
	[K in RequiredMetadataKey]: (value: unknown) => boolean;
} = {
	id: value => typeof value === 'string',
	title: value => typeof value === 'string',
	createdAt: value => typeof value === 'string',
	lastAccessedAt: value => typeof value === 'string',
	messageCount: value => typeof value === 'number',
	provider: value => typeof value === 'string',
	model: value => typeof value === 'string',
	workingDirectory: value => typeof value === 'string',
};

const requiredMetadataKeys = Object.keys(
	metadataFieldChecks,
) as RequiredMetadataKey[];

export function isValidSessionMetadata(obj: unknown): obj is SessionMetadata {
	if (!isObject(obj)) return false;
	return requiredMetadataKeys.every(key => metadataFieldChecks[key](obj[key]));
}

export function isValidSession(obj: unknown): obj is Session {
	if (!isObject(obj)) return false;
	return isValidSessionMetadata(obj) && Array.isArray(obj.messages);
}
