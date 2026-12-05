(function () {
  try {
    var raw = localStorage.getItem("ctwt_crm_session") || "";
    if (!raw) return;
    var parsed = JSON.parse(raw);
    if (parsed && parsed.accessToken) {
      document.documentElement.classList.add("has-session-token");
    }
  } catch (e) {}
})();
