import { SettingsStore } from '../../src/store.js';
import { SchedulerLock } from '../../src/lease.js';
const [file, owner] = process.argv.slice(3) as [string,string];
const store = new SettingsStore(file);
const lock = new SchedulerLock(store.db).acquire(owner, 30000);
console.log(JSON.stringify({ acquired: !!lock }));
store.close();
