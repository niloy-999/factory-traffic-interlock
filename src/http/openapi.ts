const err = { description: 'Error', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } };
const json = (ref: string) => ({ 'application/json': { schema: { $ref: `#/components/schemas/${ref}` } } });
const jid = { name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Junction id (jct_...) or code' };
const sec = [{ bearerAuth: [] }];

export const openapi = {
  openapi: '3.0.3',
  info: {
    title: 'Factory Floor Traffic & Bay Interlock API',
    version: '1.0.0',
    description:
      'Simulation / assessment prototype - NOT a certified industrial traffic controller. Clients submit intents and telemetry only; no endpoint accepts raw signal states. ' +
      'Intents (202) are *accepted*, not *executed*: actual state changes only after a controller ACK. Authenticate with POST /api/auth/login and send `Authorization: Bearer <token>`.',
  },
  servers: [{ url: '/' }],
  components: {
    securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } },
    schemas: {
      Error: { type: 'object', properties: { error: { type: 'object', properties: { code: { type: 'string' }, message: { type: 'string' }, details: {} } }, correlation_id: { type: 'string' } } },
      Telemetry: {
        type: 'object', additionalProperties: false,
        required: ['event_id', 'junction_id', 'vehicle_id', 'vehicle_type', 'event_type', 'direction', 'sequence_no', 'timestamp'],
        properties: {
          event_id: { type: 'string', description: 'Idempotency key (globally unique)' }, junction_id: { type: 'string' }, vehicle_id: { type: 'string' },
          vehicle_type: { type: 'string', enum: ['EMERGENCY', 'TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE'] },
          event_type: { type: 'string', enum: ['VEHICLE_ARRIVED', 'VEHICLE_CLEARED'] }, direction: { type: 'string', enum: ['NORTH', 'SOUTH', 'EAST', 'WEST'] },
          sequence_no: { type: 'integer', minimum: 1, description: 'Per (junction, vehicle); highest sequence wins' }, timestamp: { type: 'string', format: 'date-time' },
        },
      },
      Command: {
        type: 'object', additionalProperties: false, required: ['type'],
        properties: {
          type: { type: 'string', enum: ['MANUAL_GREEN_REQUEST', 'RETURN_TO_AUTOMATIC', 'RECONCILE_CONTROLLER'] },
          group: { type: 'string', enum: ['NORTH_SOUTH', 'EAST_WEST'], description: 'Required for MANUAL_GREEN_REQUEST only' },
          command_id: { type: 'string', description: 'Optional idempotency key' },
        },
      },
      ControllerEvent: {
        type: 'object', additionalProperties: false, required: ['junction_id', 'result'],
        properties: {
          junction_id: { type: 'string' }, result: { type: 'string', enum: ['ACK', 'NACK', 'OFFLINE', 'ONLINE'] },
          command_id: { type: 'string', description: 'Defaults to the latest pending command' },
          reported_signals: { type: 'object', description: 'Simulates the controller reporting a (possibly diverging) state' },
          delay_ms: { type: 'integer', minimum: 0, description: 'Delayed ACK/NACK: delivered later by the worker' },
        },
      },
      JunctionCreate: {
        type: 'object', additionalProperties: false, required: ['code', 'name'],
        properties: { code: { type: 'string' }, name: { type: 'string' }, config: { type: 'object', description: 'yellow_ms (>=5000), all_red_ms (>=2000), min_green_ms, max_green_ms, manual_expiry_ms, ack_timeout_ms, require_controller_confirmation, weights, priority_scores, phase_order, controller_sim' } },
      },
    },
  },
  paths: {
    '/api/health': { get: { summary: 'Liveness', responses: { 200: { description: 'ok' } } } },
    '/api/auth/login': { post: { summary: 'Log in (rate limited)', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['username', 'password'], properties: { username: { type: 'string' }, password: { type: 'string' } } } } } }, responses: { 200: { description: 'Bearer token' }, 401: err, 429: err } } },
    '/api/auth/logout': { post: { summary: 'Revoke the current session', security: sec, responses: { 204: { description: 'revoked' } } } },
    '/api/auth/me': { get: { summary: 'Current principal', security: sec, responses: { 200: { description: 'user' }, 401: err } } },
    '/api/overview': { get: { summary: 'Dashboard totals, junction cards, recent events', security: sec, responses: { 200: { description: 'overview' } } } },
    '/api/telemetry/events': {
      post: {
        summary: 'Ingest VEHICLE_ARRIVED / VEHICLE_CLEARED (idempotent by event_id)', security: sec, requestBody: { required: true, content: json('Telemetry') },
        description: '201 accepted | 200 duplicate event_id (prior result, no side effect) or business no-op (ALREADY_QUEUED / NOT_QUEUED) | 409 stale sequence or event_id reused with a different payload | 422 rejected (direction/type mismatch) | 400 malformed | 403 EMERGENCY needs SUPERVISOR/ADMIN | 404 unknown junction',
        responses: { 201: { description: 'ACCEPTED' }, 200: { description: 'DUPLICATE or NO_OP' }, 400: err, 403: err, 404: err, 409: err, 422: err, 429: err },
      },
    },
    '/api/junctions': {
      get: { summary: 'List junctions', security: sec, responses: { 200: { description: 'items' } } },
      post: { summary: 'Create / configure a junction (ADMIN)', security: sec, requestBody: { required: true, content: json('JunctionCreate') }, responses: { 201: { description: 'created' }, 400: err, 409: err } },
    },
    '/api/junctions/{id}': { get: { summary: 'Junction details + configuration', security: sec, parameters: [jid], responses: { 200: { description: 'junction' }, 404: err } } },
    '/api/junctions/{id}/config': { patch: { summary: 'Update configuration (ADMIN). Refused with 409 TRANSITION_IN_PROGRESS while YELLOW/ALL_RED (except controller_sim)', security: sec, parameters: [jid], responses: { 200: { description: 'updated' }, 400: err, 409: err } } },
    '/api/junctions/{id}/state': { get: { summary: 'Mode, phase, DESIRED vs ACTUAL signals, controller status', security: sec, parameters: [jid], responses: { 200: { description: 'state' } } } },
    '/api/junctions/{id}/queues': { get: { summary: 'Directional queues + scheduler score breakdown', security: sec, parameters: [jid], responses: { 200: { description: 'queues' } } } },
    '/api/junctions/{id}/controller': { get: { summary: 'Controller view: pending commands, ACK log, scheduled simulator work', security: sec, parameters: [jid], responses: { 200: { description: 'controller' } } } },
    '/api/junctions/{id}/commands': {
      post: {
        summary: 'Operator intent (MANUAL_GREEN_REQUEST | RETURN_TO_AUTOMATIC | RECONCILE_CONTROLLER)', security: sec, parameters: [jid], requestBody: { required: true, content: json('Command') },
        description: '202 accepted (NOT executed: signals still go YELLOW -> ALL_RED -> GREEN) | 409 rejected with a reason code (JUNCTION_DEGRADED, EMERGENCY_ACTIVE, CONTROLLER_OFFLINE) | 200 duplicate command_id',
        responses: { 202: { description: 'ACCEPTED' }, 200: { description: 'DUPLICATE' }, 400: err, 403: err, 409: err },
      },
    },
    '/api/junctions/{id}/history': {
      get: {
        summary: 'Immutable, filterable audit history (newest first)', security: sec,
        parameters: [jid, ...['type', 'direction', 'mode', 'outcome', 'actor', 'q', 'from', 'to', 'limit', 'offset'].map((n) => ({ name: n, in: 'query', required: false, schema: { type: n === 'limit' || n === 'offset' ? 'integer' : 'string' } }))],
        responses: { 200: { description: 'page of audit events' }, 400: err },
      },
    },
    '/api/junctions/{id}/stream': { get: { summary: 'Server-Sent Events: `update` events carry a change token; refetch state on each', security: sec, parameters: [jid], responses: { 200: { description: 'text/event-stream' } } } },
    '/api/stream': { get: { summary: 'Global SSE change stream', security: sec, responses: { 200: { description: 'text/event-stream' } } } },
    '/api/controller/ack': {
      post: {
        summary: 'Simulate controller ACK / NACK / OFFLINE / ONLINE (incl. delayed ACK via delay_ms)', security: sec, requestBody: { required: true, content: json('ControllerEvent') },
        description: '200 applied | 202 scheduled (delayed) | 404 unknown command | 409 rejected (STALE_ACK, DUPLICATE_ACK, LATE_ACK_AFTER_TIMEOUT, COMMAND_NOT_ACTIVE, CONTROLLER_OFFLINE, ALREADY_OFFLINE/ONLINE)',
        responses: { 200: { description: 'ACCEPTED' }, 202: { description: 'SCHEDULED' }, 404: err, 409: err },
      },
    },
  },
};
