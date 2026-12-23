/* 401 门页脚本：这是整页文档而不是控制台片段，所以用普通脚本而非 ES 模块。
   前端不保存令牌——登录成功后服务端直接种 HttpOnly cookie 并 200 出页，之后刷新、导航、
   同源 API 都由浏览器自动带上，不会再回到这里。本脚本只做两件事：显示「令牌无效」的提示；
   提交时把 ?token= 拼回去并保留 hash（服务端认了令牌就把它换成 cookie，地址栏随即清干净）。 */
(function () {
  'use strict';
  var params = new URLSearchParams(location.search);
  var hash = location.hash || '';
  var rejected = Boolean(params.get('token'));
  var notice = rejected ? '令牌无效或已更换，请重新输入。' : '';

  if (rejected) {
    // 失效令牌不留在地址栏与历史记录里；hash 保留，提交时再拼回去。
    try { history.replaceState({}, '', location.pathname + hash); } catch (e) { /* 忽略 */ }
  }

  document.addEventListener('DOMContentLoaded', function () {
    var form = document.getElementById('gateForm');
    var input = document.getElementById('gateToken');
    var error = document.getElementById('gateError');
    if (!form || !input) return;

    if (notice) showError(notice);

    form.addEventListener('submit', function (event) {
      event.preventDefault();
      var value = input.value.trim();
      if (!value) { showError('请先填入控制台令牌。'); input.focus(); return; }
      location.replace('/?token=' + encodeURIComponent(value) + hash);
    });
    input.focus();

    function showError(text) {
      if (!error) return;
      error.textContent = text;
      error.hidden = false;
    }
  });
})();
