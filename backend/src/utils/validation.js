import {
  CONNECTION_STATES,
  SUPPORTED_OBJECT_TYPES,
  SUPPORTED_OPERATIONS,
  SUPPORTED_RESOLUTION_STRATEGIES
} from '../config.js';

export class HttpError extends Error {
  constructor(status, message, code = 'BAD_REQUEST') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function requireNonEmptyString(value, fieldName) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new HttpError(400, `${fieldName} must be a non-empty string`, 'VALIDATION_ERROR');
  }
  return value.trim();
}

export function optionalString(value, fieldName) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new HttpError(400, `${fieldName} must be a string`, 'VALIDATION_ERROR');
  }
  return value;
}

export function requireFiniteNumber(value, fieldName, { min = -Infinity, max = Infinity } = {}) {
  const num = typeof value === 'number' ? value : Number(value);
  if (value === '' || value === null || value === undefined || !Number.isFinite(num)) {
    throw new HttpError(400, `${fieldName} must be a finite number`, 'VALIDATION_ERROR');
  }
  if (num < min || num > max) {
    throw new HttpError(400, `${fieldName} must be between ${min} and ${max}`, 'VALIDATION_ERROR');
  }
  return num;
}

export function optionalFiniteNumber(value, fieldName, opts = {}) {
  if (value === undefined || value === null || value === '') return undefined;
  return requireFiniteNumber(value, fieldName, opts);
}

export function requireEnum(value, allowedSet, fieldName) {
  if (typeof value !== 'string' || !allowedSet.has(value)) {
    throw new HttpError(
      400,
      `Invalid ${fieldName}: ${String(value)}. Expected one of: ${Array.from(allowedSet).join(', ')}`,
      'VALIDATION_ERROR'
    );
  }
  return value;
}

export function optionalHexColor(value, fieldName = 'color_hex') {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !/^#[0-9A-Fa-f]{6}$/.test(value)) {
    throw new HttpError(400, `${fieldName} must be a 6-digit hex color like #FDE68A`, 'VALIDATION_ERROR');
  }
  return value.toUpperCase();
}

export function requireBase64(value, fieldName) {
  if (typeof value !== 'string' || value.length === 0 || !/^[A-Za-z0-9+/=]+$/.test(value)) {
    throw new HttpError(400, `${fieldName} must be a valid base64 string`, 'VALIDATION_ERROR');
  }
  return value;
}

export function validateOperationPayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'Request body must be a JSON object', 'VALIDATION_ERROR');
  }
  requireNonEmptyString(body.userId, 'userId');
  requireEnum(body.operation, SUPPORTED_OPERATIONS, 'operation');

  if (body.objectType !== undefined) {
    requireEnum(body.objectType, SUPPORTED_OBJECT_TYPES, 'objectType');
  }
  if (body.connectionState !== undefined) {
    requireEnum(body.connectionState, CONNECTION_STATES, 'connectionState');
  }
  if (body.causalParentEventIds !== undefined && body.causalParentEventIds !== null) {
    if (!Array.isArray(body.causalParentEventIds) || !body.causalParentEventIds.every((id) => typeof id === 'string')) {
      throw new HttpError(400, 'causalParentEventIds must be an array of strings', 'VALIDATION_ERROR');
    }
  }
  if (body.knownSequenceNo !== undefined && body.knownSequenceNo !== null) {
    requireFiniteNumber(body.knownSequenceNo, 'knownSequenceNo', { min: 0 });
  }
  const patch = body.patch || {};
  if (typeof patch !== 'object' || Array.isArray(patch)) {
    throw new HttpError(400, 'patch must be an object', 'VALIDATION_ERROR');
  }
  optionalFiniteNumber(patch.x, 'patch.x');
  optionalFiniteNumber(patch.y, 'patch.y');
  optionalFiniteNumber(patch.width, 'patch.width', { min: 0 });
  optionalFiniteNumber(patch.height, 'patch.height', { min: 0 });
  optionalFiniteNumber(patch.z_index, 'patch.z_index', { min: -100000, max: 100000 });
  if (patch.color_hex !== undefined) optionalHexColor(patch.color_hex, 'patch.color_hex');
}

export function validateNetworkControlPayload(body) {
  if (!body || typeof body !== 'object') {
    throw new HttpError(400, 'Request body must be a JSON object', 'VALIDATION_ERROR');
  }
  if (body.side !== undefined && !['A', 'B', 'userA', 'userB'].includes(body.side)) {
    throw new HttpError(400, 'side must be A, B, userA, or userB', 'VALIDATION_ERROR');
  }
  optionalFiniteNumber(body.rttMs, 'rttMs', { min: 0, max: 60000 });
  optionalFiniteNumber(body.jitterMs, 'jitterMs', { min: 0, max: 10000 });
  optionalFiniteNumber(body.packetLossPct, 'packetLossPct', { min: 0, max: 100 });
  optionalFiniteNumber(body.bandwidthMbps, 'bandwidthMbps', { min: 0.001, max: 100000 });
  if (body.dropPolicy !== undefined && !['RETRANSMIT', 'QUEUE'].includes(body.dropPolicy)) {
    throw new HttpError(400, 'dropPolicy must be RETRANSMIT or QUEUE', 'VALIDATION_ERROR');
  }
}

export function validateTelemetryPayload(body) {
  if (!body || typeof body !== 'object') {
    throw new HttpError(400, 'Request body must be a JSON object', 'VALIDATION_ERROR');
  }
  if (body.fps === undefined && body.frame_time_ms === undefined) {
    throw new HttpError(400, 'At least one of fps or frame_time_ms is required', 'VALIDATION_ERROR');
  }
  optionalFiniteNumber(body.fps, 'fps', { min: 0.1, max: 500 });
  optionalFiniteNumber(body.frame_time_ms, 'frame_time_ms', { min: 0.1, max: 10000 });
  optionalFiniteNumber(body.object_count, 'object_count', { min: 0 });
  optionalFiniteNumber(body.visible_object_count, 'visible_object_count', { min: 0 });
  optionalFiniteNumber(body.concurrent_users, 'concurrent_users', { min: 1 });
  optionalFiniteNumber(body.pending_remote_updates, 'pending_remote_updates', { min: 0 });
  optionalFiniteNumber(body.estimated_draw_calls, 'estimated_draw_calls', { min: 0 });
  optionalFiniteNumber(body.rtt_ms, 'rtt_ms', { min: 0, max: 60000 });
  optionalFiniteNumber(body.jitter_ms, 'jitter_ms', { min: 0, max: 10000 });
  optionalFiniteNumber(body.packet_loss_pct, 'packet_loss_pct', { min: 0, max: 100 });
  optionalFiniteNumber(body.sync_delay_ms, 'sync_delay_ms', { min: 0, max: 600000 });
}

export function validateResolutionPayload(body) {
  if (!body || typeof body !== 'object') {
    throw new HttpError(400, 'Request body must be a JSON object', 'VALIDATION_ERROR');
  }
  requireEnum(body.strategy, SUPPORTED_RESOLUTION_STRATEGIES, 'strategy');
  if (body.strategy === 'CUSTOM_VALUE' && body.customValue === undefined) {
    throw new HttpError(400, 'customValue is required when strategy is CUSTOM_VALUE', 'VALIDATION_ERROR');
  }
}
