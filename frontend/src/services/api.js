export const API_URL = import.meta.env.VITE_API_URL || "http://localhost:8000";

const NO_REFRESH = [
  "/auth/login",
  "/auth/register",
  "/auth/refresh",
  "/auth/forgot-password",
  "/auth/reset-password",
];

let refreshPromise = null;

export function getStoredUser() {
  try {
    return JSON.parse(localStorage.getItem("user") || "null");
  } catch {
    return null;
  }
}

export function isAuthenticated() {
  return Boolean(localStorage.getItem("access_token"));
}

export function saveSession(data) {
  if (data?.access_token) localStorage.setItem("access_token", data.access_token);
  if (data?.refresh_token) localStorage.setItem("refresh_token", data.refresh_token);
  if (data?.user) localStorage.setItem("user", JSON.stringify(data.user));
}

export function clearSession() {
  localStorage.removeItem("access_token");
  localStorage.removeItem("refresh_token");
  localStorage.removeItem("user");
  refreshPromise = null;
}

function errorMessage(data, fallback) {
  if (typeof data?.detail === "string") return data.detail;
  if (Array.isArray(data?.detail)) {
    const joined = data.detail
      .map((item) => item?.msg || item?.message || "")
      .filter(Boolean)
      .join(", ");
    if (joined) return joined;
  }
  if (typeof data?.message === "string") return data.message;
  return fallback;
}

async function readBody(response) {
  const type = response.headers.get("content-type") || "";
  try {
    return type.includes("application/json") ? await response.json() : await response.text();
  } catch {
    return null;
  }
}

function refreshAccessToken() {
  if (refreshPromise) return refreshPromise;

  refreshPromise = (async () => {
    try {
      const refreshToken = localStorage.getItem("refresh_token");
      if (!refreshToken) throw new Error("No refresh token available");

      const response = await fetch(`${API_URL}/auth/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refresh_token: refreshToken }),
      });
      const data = await readBody(response);

      if (!response.ok || !data?.access_token) {
        throw new Error(errorMessage(data, "Your session has expired. Please sign in again."));
      }

      saveSession(data);
      return data.access_token;
    } catch (error) {
      clearSession();
      throw error;
    } finally {
      refreshPromise = null;
    }
  })();

  return refreshPromise;
}

export async function apiRequest(endpoint, options = {}, retry = true) {
  const headers = { ...options.headers };

  if (!(options.body instanceof FormData) && !headers["Content-Type"]) {
    headers["Content-Type"] = "application/json";
  }

  const token = localStorage.getItem("access_token");
  if (token) headers.Authorization = `Bearer ${token}`;

  let response;
  try {
    response = await fetch(`${API_URL}${endpoint}`, {
      ...options,
      headers,
      credentials: "include",
    });
  } catch {
    throw new Error("Unable to reach the server. Please make sure the backend is running.");
  }

  if (response.status === 401 && retry && !NO_REFRESH.includes(endpoint)) {
    try {
      await refreshAccessToken();
    } catch {
      throw new Error("Your session has expired. Please sign in again.");
    }
    return apiRequest(endpoint, options, false);
  }

  const data = await readBody(response);

  if (!response.ok) {
    throw new Error(errorMessage(data, `Request failed (${response.status})`));
  }

  return data;
}

const post = (endpoint, body, retry) =>
  apiRequest(endpoint, { method: "POST", body: JSON.stringify(body) }, retry);

const patch = (endpoint) => apiRequest(endpoint, { method: "PATCH" });

export async function loginUser(email, password) {
  const data = await post("/auth/login", { email: email.trim().toLowerCase(), password }, false);
  saveSession(data);
  return data;
}

export const registerUser = (name, email, password) =>
  post("/auth/register", { name: name.trim(), email: email.trim().toLowerCase(), password }, false);

export async function logoutUser() {
  const refreshToken = localStorage.getItem("refresh_token");
  try {
    if (refreshToken) await post("/auth/logout", { refresh_token: refreshToken }, false);
  } catch {
    clearSession();
  }
  clearSession();
}

export const requestPasswordReset = (email) =>
  post("/auth/forgot-password", { email: email.trim().toLowerCase() }, false);

export const resetPassword = (token, newPassword) =>
  post("/auth/reset-password", { token: token.trim(), new_password: newPassword }, false);

export async function completeGoogleLogin() {
  const response = await fetch(`${API_URL}/auth/google/session`, { credentials: "include" });
  const data = await readBody(response);

  if (!response.ok || !data?.access_token) {
    throw new Error(errorMessage(data, "Google authentication failed"));
  }

  saveSession(data);
  return data;
}

export const listInterviews = () => apiRequest("/interviews/");
export const getInterview = (id) => apiRequest(`/interviews/${id}`);
export const createInterview = (payload) => post("/interviews/", payload);
export const startInterview = (id) => patch(`/interviews/${id}/start`);
export const completeInterview = (id) => patch(`/interviews/${id}/complete`);
export const getQuestions = (id) => apiRequest(`/interviews/${id}/questions`);
export const getResult = (id) => apiRequest(`/interviews/${id}/result`);
export const submitAnswer = (id, payload) => post(`/interviews/${id}/answers`, payload);

export function sendFaceFrame(id, blob) {
  const form = new FormData();
  form.append("frame", blob, "frame.jpg");
  return apiRequest(`/interviews/${id}/face-frame`, { method: "POST", body: form });
}

export const saveKnowledgeText = (sourceType, sourceName, content, interviewId = null) =>
  post("/knowledge/text", {
    source_type: sourceType,
    source_name: sourceName,
    content,
    interview_id: interviewId,
  });

export function uploadKnowledgeDocument(file, sourceType = "resume", interviewId = null) {
  const form = new FormData();
  form.append("file", file);
  form.append("source_type", sourceType);
  if (interviewId !== null && interviewId !== undefined) {
    form.append("interview_id", String(interviewId));
  }
  return apiRequest("/knowledge/upload", { method: "POST", body: form });
}

export const getKnowledgeSources = () => apiRequest("/knowledge/");
