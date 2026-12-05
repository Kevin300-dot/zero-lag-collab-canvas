import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const BACKEND_DIR = path.resolve(__dirname, '..');
export const ROOT_DIR = path.resolve(BACKEND_DIR, '..');
export const DATASET_DIR = path.join(ROOT_DIR, 'datasets', '02_synthetic_project_data');
export const REAL_DATA_DIR = path.join(ROOT_DIR, 'datasets', '01_real_source_data');
export const DOCUMENTATION_DIR = path.join(ROOT_DIR, 'datasets', '03_documentation');
export const PUBLIC_DIR = path.join(BACKEND_DIR, 'public');
export const DATA_DIR = path.join(BACKEND_DIR, 'data');
export const DB_PATH = process.env.COLLAB_DB_PATH || path.join(DATA_DIR, 'studio.sqlite');

export const PORT = Number(process.env.PORT || 1234);
export const HOST = process.env.HOST || '0.0.0.0';

// Comma-separated allowlist for the Vite dev server and deployed frontend.
export const CORS_ORIGINS = (
  process.env.CORS_ORIGINS ||
  'http://localhost:5173,http://127.0.0.1:5173,http://localhost:1234,http://127.0.0.1:1234'
)
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

export const SUPPORTED_OBJECT_TYPES = new Set([
  'sticky_note',
  'text_box',
  'rectangle',
  'ellipse',
  'diamond',
  'triangle',
  'star',
  'freehand_stroke',
  'connector'
]);

export const SUPPORTED_OPERATIONS = new Set([
  'CREATE_OBJECT',
  'MOVE',
  'RESIZE',
  'UPDATE_TEXT',
  'CHANGE_COLOR',
  'REORDER',
  'CONNECT',
  'DUPLICATE',
  'DELETE',
  'RESTORE',
  'UPDATE_PROPERTY'
]);

export const SUPPORTED_RESOLUTION_STRATEGIES = new Set([
  'KEEP_A',
  'KEEP_B',
  'MERGE_BOTH',
  'CUSTOM_VALUE',
  'RESTORE_OBJECT',
  'CONFIRM_DELETE'
]);

export const CONNECTION_STATES = new Set([
  'ONLINE',
  'OFFLINE',
  'RECONNECTING',
  'SYNCHRONISING',
  'SYNCHRONISED'
]);

export const USER_COLORS = [
  '#2563EB',
  '#16A34A',
  '#D97706',
  '#7C3AED',
  '#DB2777',
  '#0891B2',
  '#EA580C'
];
