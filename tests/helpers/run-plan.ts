// Child process for tests/plan.test.ts: runs a plan in a second process.
//   tsx tests/helpers/run-plan.ts <plan_id>
import { executePlan } from '../../src/plan/run.js';

const id = process.argv[2] ?? '';
const p = await executePlan(id);
process.stdout.write(JSON.stringify({ state: p.state, pid: process.pid }));
