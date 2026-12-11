const api = require('../../utils/api');
const { formatTime } = require('../../utils/time');

const FLOW_TEXT = {
  frozen: '收益入账（售后保障期内待结算）',
  settle: '待结算收益转为可提现余额',
  rollback: '退款扣回该单收益',
  withdraw_freeze: '提现申请中（待发放）',
  withdraw_issue: '提现已发起（待确认收款）',
  withdraw_done: '提现已全部发放',
  withdraw_confirm: '已确认收款，提现到账',
  withdraw_reject_refund: '提现被驳回，金额已退回',
  withdraw_expire_refund: '超时未确认收款，金额已退回',
  withdraw_submit_fail_refund: '提现打款失败，金额已退回',
  merchant_settle: '商品订单完成，商家货款入账',
  merchant_rollback: '退款扣回该单商家货款',
};

Page({
  data: { flows: [], balanceYuan: '0.00', frozenYuan: '0.00', debtYuan: '0.00' },
  onShow() {
    if (typeof this.getTabBar === 'function' && this.getTabBar()) this.getTabBar().setData({ selected: 2 });
    const merchantId = getApp().globalData.merchantId;
    if (!merchantId) { wx.reLaunch({ url: '/subpkg-merchant/pages/login/login' }); return; }
    api.get('/api/merchant/earnings', { merchantId }).then((e) => {
      this.setData({
        balanceYuan: api.fen2yuan(e.balanceFen),
        frozenYuan: api.fen2yuan(e.frozenFen),
        debtYuan: api.fen2yuan(e.debtFen),
        flows: e.flows.map((f) => ({ ...f, text: FLOW_TEXT[f.status] || f.status, yuan: api.fen2yuan(f.fen), timeText: formatTime(f.ts) })),
      });
    }).catch((err) => { this.setData({ balanceYuan: '暂不可用', frozenYuan: '暂不可用', debtYuan: '暂不可用', flows: [] }); wx.showToast({ title: err.message, icon: 'none' }); });
  },
});
