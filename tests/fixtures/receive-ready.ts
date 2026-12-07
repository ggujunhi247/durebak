import assert from 'node:assert/strict';
import {setTimeout as wait} from 'node:timers/promises';
import type {Store} from '../../src/store.js';

type Batch = ReturnType<Store['receive']>;

export async function receiveReady(receive:()=>Promise<Batch>, count:number):Promise<Batch['items']> {
 const items:Batch['items']=[];
 for(let attempt=0;attempt<4;attempt++){
  const batch=await receive();
  items.push(...batch.items);
  if(items.length>=count)return items;
  assert.ok(batch.retry_after_ms!==null,'expected a pending message');
  await wait(Math.max(10,batch.retry_after_ms));
 }
 assert.fail(`expected ${count} deliveries, received ${items.length}`);
}
