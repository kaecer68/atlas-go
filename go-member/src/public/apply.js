/* ATLAS-GO 會員中心 — 申請頁互動邏輯 */

const form = document.getElementById("applyForm");
const submitBtn = document.getElementById("submitBtn");
const submitText = document.getElementById("submitText");
const submitSpinner = document.getElementById("submitSpinner");
const formAlert = document.getElementById("formAlert");
const successCard = document.getElementById("successCard");

const fields = {
  email: document.getElementById("email"),
  password: document.getElementById("password"),
  name: document.getElementById("name"),
  phone: document.getElementById("phone"),
  gender: document.getElementById("gender"),
};

const errors = {
  email: document.getElementById("email-error"),
  password: document.getElementById("password-error"),
  name: document.getElementById("name-error"),
};

const passwordHint = document.getElementById("password-hint");
const passwordBar = document.getElementById("passwordStrengthBar");

// ─── 密碼強度即時計算 ────────────────────────────────────────
function passwordStrength(pw) {
  if (!pw) return { level: "", label: "" };

  // 太短:直接弱
  if (pw.length < 8) {
    return { level: "weak", label: "太短(至少 8 字元)" };
  }

  const hasLower = /[a-z]/.test(pw);
  const hasUpper = /[A-Z]/.test(pw);
  const hasDigit = /[0-9]/.test(pw);
  const hasSymbol = /[^a-zA-Z0-9]/.test(pw);
  const diversity = [hasLower, hasUpper, hasDigit, hasSymbol].filter(Boolean).length;

  // 強:12 字元以上且 3+ 種字元類型
  if (pw.length >= 12 && diversity >= 3) {
    return { level: "strong", label: "強 — 符合安全建議" };
  }

  // 中等:8 字元以上 + 至少 2 種字元類型
  if (pw.length >= 8 && diversity >= 2) {
    return { level: "medium", label: "中等 — 建議 12 字元以上更安全" };
  }

  // 弱:8-11 字元但太單調
  return { level: "weak", label: "弱 — 建議加入大小寫與數字" };
}

function updatePasswordUI() {
  const pw = fields.password.value;
  const track = document.getElementById("pwStrengthTrack");
  if (track) track.hidden = !pw;
  const result = passwordStrength(pw);
  passwordBar.className = "pw-strength__fill";
  if (result.level) passwordBar.classList.add(`is-${result.level}`);
  passwordHint.textContent = pw ? result.label : "";
  passwordHint.style.color =
    result.level === "weak" ? "var(--color-destructive)" :
    result.level === "medium" ? "var(--color-gold)" :
    result.level === "strong" ? "var(--color-primary)" :
    "var(--color-muted-foreground)";
}

fields.password.addEventListener("input", () => {
  clearError("password");
  updatePasswordUI();
});

// ─── 欄位錯誤訊息 ────────────────────────────────────────
function showError(field, message) {
  if (!fields[field]) return;
  fields[field].classList.add("is-error");
  if (errors[field]) {
    errors[field].textContent = message;
    errors[field].classList.add("show");
  }
}

function clearError(field) {
  if (!fields[field]) return;
  fields[field].classList.remove("is-error");
  if (errors[field]) {
    errors[field].textContent = "";
    errors[field].classList.remove("show");
  }
}

function clearAllErrors() {
  for (const f of Object.keys(fields)) clearError(f);
  formAlert.classList.add("hidden");
  formAlert.textContent = "";
}

// ─── 即時驗證(失焦時) ────────────────────────────────────────
fields.email.addEventListener("blur", () => {
  const v = fields.email.value.trim();
  if (!v) showError("email", "請輸入電子郵件");
  else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) showError("email", "電子郵件格式不正確");
});

fields.name.addEventListener("blur", () => {
  if (!fields.name.value.trim()) showError("name", "請填寫顯示名稱");
});

fields.email.addEventListener("input", () => clearError("email"));
fields.name.addEventListener("input", () => clearError("name"));

// phone 簡單驗證(失焦時)
fields.phone.addEventListener("blur", () => {
  const v = fields.phone.value.trim();
  if (v && !/^[0-9+\-\s()]{6,20}$/.test(v)) {
    showError("phone", "電話號碼格式不正確");
  }
});
fields.phone.addEventListener("input", () => clearError("phone"));

// ─── 提交 ────────────────────────────────────────
async function handleSubmit(e) {
  e.preventDefault();
  clearAllErrors();

  const email = fields.email.value.trim();
  const password = fields.password.value;
  const name = fields.name.value.trim();
  const phone = fields.phone.value.trim();
  const gender = fields.gender.value;

  // client-side 驗證
  let valid = true;
  if (!email) { showError("email", "請輸入電子郵件"); valid = false; }
  else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { showError("email", "電子郵件格式不正確"); valid = false; }

  if (!password) { showError("password", "請設定密碼"); valid = false; }
  else if (password.length < 8) { showError("password", "密碼至少 8 個字元"); valid = false; }
  else if (!/[a-zA-Z]/.test(password)) { showError("password", "密碼需包含英文字母"); valid = false; }
  else if (!/[0-9]/.test(password)) { showError("password", "密碼需包含數字"); valid = false; }

  if (!name) { showError("name", "請填寫顯示名稱"); valid = false; }

  if (phone && !/^[0-9+\-\s()]{6,20}$/.test(phone)) {
    showError("phone", "電話號碼格式不正確"); valid = false;
  }

  if (!valid) return;

  // 鎖定按鈕 + 顯示 spinner
  submitBtn.disabled = true;
  submitText.textContent = "送出中...";
  submitSpinner.hidden = false;

  try {
    const payload = { email, password, name };
    if (phone) payload.phone = phone;
    if (gender) payload.gender = gender;

    const response = await fetch("/api/v1/applications", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      const errorCode = data?.error?.code;
      const errorMsg = data?.error?.message || "註冊失敗,請稍後再試";

      if (errorCode === "EMAIL_ALREADY_EXISTS") {
        showError("email", "此電子郵件已被申請過");
      } else if (errorCode === "VALIDATION_ERROR" && data?.error?.field) {
        showError(data.error.field, errorMsg);
      } else {
        formAlert.textContent = errorMsg;
        formAlert.classList.remove("hidden");
        formAlert.scrollIntoView({ behavior: "smooth", block: "center" });
      }
      return;
    }

    // 成功:切換到 successCard + 存 email 到 localStorage + dataset
    // (讓「立即登入」按鈕可以預填 email)
    try { localStorage.setItem("go_member_email", email); } catch (e) {}
    form.classList.add("hidden");
    successCard.classList.remove("hidden");
    successCard.dataset.email = email;
    successCard.scrollIntoView({ behavior: "smooth", block: "center" });
  } catch (err) {
    formAlert.textContent = "網路錯誤,請檢查連線後再試";
    formAlert.classList.remove("hidden");
  } finally {
    submitBtn.disabled = false;
    submitText.textContent = "註冊";
    submitSpinner.hidden = true;
  }
}

form.addEventListener("submit", handleSubmit);
