'use strict';
/** 设置真实有效直推以让指定用户在测试中取得 V1；不修改业务资格数据。 */
module.exports = function grantV1Fixture(db, uid) {
  db.switches.set('levelThresholds', { V1: 1, V2: 100, V3: 1000, V4: 10000, V5: 100000, V6: 1000000 });
  const member = `level-fixture-${uid}`;
  db.users.insert({ id: member, directUserId: uid, lastLoginAt: new Date().toISOString() });
  db.orders.insert({ userId: member, payType: 'WX_PAY', status: 'done', paidFen: 100, createdAt: '2020-01-01T00:00:00.000Z' });
};
