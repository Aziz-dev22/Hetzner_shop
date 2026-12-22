const tg = window.Telegram?.WebApp;
const statusEl = document.querySelector("#status");
const walletEl = document.querySelector("#wallet");

if (tg) {
  tg.ready();
  tg.expand();
  const user = tg.initDataUnsafe?.user;
  if (user?.first_name) {
    document.querySelector(".welcome h1").textContent = `سلام ${user.first_name}، خوش آمدید 👋`;
  }
  if (tg.initData) {
    fetch("/api/auth/telegram", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ initData: tg.initData })
    }).then(async (response) => {
      if (!response.ok) throw new Error("auth_failed");
      statusEl.textContent = "متصل";
      statusEl.style.color = "#55d5b0";
    }).catch(() => {
      statusEl.textContent = "خطا در احراز هویت";
      statusEl.style.color = "#ff9b9b";
    });
  } else {
    statusEl.textContent = "پیش‌نمایش";
  }
} else {
  statusEl.textContent = "حالت مرورگر";
}
