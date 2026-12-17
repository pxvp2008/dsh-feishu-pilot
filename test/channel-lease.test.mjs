import test from 'node:test';
import assert from 'node:assert/strict';

import { acquireChannelLease } from '../lib/feishu/channel-lease.js';

function freshAppId() {
  return `cli_${Math.random().toString(16).slice(2)}`;
}

test('同一 appId 的新连接接管旧连接，旧租约释放不影响新连接', () => {
  const appId = freshAppId();
  let canceledA = 0;
  let canceledB = 0;
  const leaseA = acquireChannelLease(appId, Symbol('a'), () => { canceledA += 1; });
  const leaseB = acquireChannelLease(appId, Symbol('b'), () => { canceledB += 1; });
  try {
    assert.equal(leaseA.superseded, false);
    assert.equal(leaseB.superseded, true);
    assert.equal(canceledA, 1);

    leaseA.release(); // 旧实例的 release 不能清掉新实例租约
    const probe = acquireChannelLease(appId, Symbol('probe'), () => { canceledB += 1; });
    try {
      assert.equal(probe.superseded, true);
      assert.equal(canceledB, 1);
    } finally {
      probe.release();
    }
  } finally {
    leaseA.release();
    leaseB.release();
  }
});

test('同一连接重新 start 不会自己接管自己', () => {
  const appId = freshAppId();
  let canceled = 0;
  const token = Symbol('same');
  const leaseA = acquireChannelLease(appId, token, () => { canceled += 1; });
  const leaseB = acquireChannelLease(appId, token, () => { canceled += 1; });
  try {
    assert.equal(leaseA.superseded, false);
    assert.equal(leaseB.superseded, false);
    assert.equal(canceled, 0);
  } finally {
    leaseA.release();
    leaseB.release();
  }
});
