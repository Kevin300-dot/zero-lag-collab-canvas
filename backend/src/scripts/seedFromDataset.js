import { createDatabase } from '../db/database.js';
import { seedDatabaseFromDataset } from '../db/seeder.js';

const force = process.argv.includes('--force');
const db = createDatabase();
const result = seedDatabaseFromDataset(db, { force });
console.log('Seed result:', JSON.stringify(result, null, 2));
db.close();
