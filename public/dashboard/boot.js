(function () {
  try {
    var theme = localStorage.getItem("ctwt_inbox_theme_v1");
    if (theme === "dark") {
      document.documentElement.dataset.theme = "dark";
    }
    var raw = localStorage.getItem("ctwt_inbox_session_v1") || "";
    if (!raw) return;
    var parsed = JSON.parse(raw);
    if (parsed && parsed.accessToken) {
      document.documentElement.classList.add("has-session-token");
    }
  } catch (e) {}
})();
