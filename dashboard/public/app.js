/**
 * SYTECH DEVICE TRACKING - Frontend Application Logic (v4.0)
 */

const API_BASE = window.location.origin;
let authToken = localStorage.getItem("sytech_access_token");
let sessionUser = null;
const nativeFetch = window.fetch.bind(window);

window.fetch = (input, init = {}) => {
  const url = typeof input === "string" ? input : input.url;

  if (!authToken || !url.startsWith(API_BASE)) {
    return nativeFetch(input, init);
  }

  const headers = new Headers(init.headers || {});
  headers.set("Authorization", `Bearer ${authToken}`);

  return nativeFetch(input, {
    ...init,
    headers
  });
};


let currentDeviceId = null;
let deviceCache = [];
let usersCache = [];
let recoveryCaseCache = [];
let previewRequest = 0;
let currentPreview = null;
let currentDevice = null;

let selectedServiceTier = "full_intel_dossier";
let selectedPaymentMethod = "Orange Money";


/* ============================================================
   WEBSOCKET STATE
============================================================ */

let ws = null;

/*
 * Only one reconnect timer may exist at a time.
 * This prevents multiple closed sockets from each starting
 * their own reconnect loop.
 */
let wsReconnectTimer = null;

/*
 * Number of consecutive reconnect attempts.
 * Used to gradually increase the retry delay.
 */
let wsReconnectAttempts = 0;

/*
 * Set to true when we intentionally close the connection,
 * for example during sign-out.
 *
 * When true, ws.onclose must NOT reconnect.
 */
let wsManualClose = false;

/*
 * Incremented whenever a new socket is created.
 *
 * Event callbacks belonging to an older socket can therefore
 * detect that they are stale and do nothing.
 */
let wsGeneration = 0;

const WS_BASE_RECONNECT_DELAY = 4000;
const WS_MAX_RECONNECT_DELAY = 30000;


let logoTapCount = 0;
let logoTapTimer = null;


// Simulator local states
let phoneFailedAttempts = 0;
let laptopFailedAttempts = 0;


/* ============================================================
   INITIALIZATION
============================================================ */

document.addEventListener("DOMContentLoaded", () => {
  document
    .getElementById("loginForm")
    .addEventListener("submit", submitLogin);

  restoreSession();
  setupLogoGesture();
  document.getElementById("partnerProfileForm")?.addEventListener("submit", submitPartnerProfile);
  document.getElementById("partnerIntakeForm")?.addEventListener("submit", submitPartnerIntake);
  document.getElementById("partnerOtpForm")?.addEventListener("submit", verifyPartnerOwner);

});


/* ============================================================
   AUTHENTICATION
============================================================ */

async function restoreSession() {
  if (!authToken) return;

  try {
    const res = await fetch(`${API_BASE}/api/auth/me`);

    if (!res.ok) {
      throw new Error("Session expired");
    }

    sessionUser = await res.json();

    startAuthenticatedDashboard();

  } catch (_) {
    stopWebSocket();

    localStorage.removeItem("sytech_access_token");
    authToken = null;
    sessionUser = null;
  }
}


async function submitLogin(event) {
  event.preventDefault();

  const error = document.getElementById("loginError");

  try {
    const res = await nativeFetch(
      `${API_BASE}/api/auth/login`,
      {
        method: "POST",

        headers: {
          "Content-Type": "application/json"
        },

        body: JSON.stringify({
          primary_contact:
            document
              .getElementById("loginContact")
              .value
              .trim(),

          password:
            document
              .getElementById("loginPassword")
              .value
        })
      }
    );

    const data = await res.json();

    if (!res.ok) {
      throw new Error(
        data.detail ||
        "Sign-in failed"
      );
    }

    authToken = data.access_token;

    localStorage.setItem(
      "sytech_access_token",
      authToken
    );

    sessionUser = data.user;

    /*
     * A fresh login starts a fresh WebSocket lifecycle.
     */
    wsManualClose = false;
    wsReconnectAttempts = 0;

    startAuthenticatedDashboard();

  } catch (err) {
    error.textContent = err.message;
    error.classList.remove("hidden");
  }
}


async function signOut() {
  try {
    /*
     * Stop WebSocket BEFORE invalidating authentication.
     *
     * This prevents the socket's close handler from starting
     * another connection while the user is signing out.
     */
    stopWebSocket();

    const response = await fetch(
      `${API_BASE}/api/auth/logout`,
      {
        method: "POST"
      }
    );

    if (
      !response.ok &&
      response.status !== 401
    ) {
      throw new Error(
        "Sign-out failed"
      );
    }

    authToken = null;
    sessionUser = null;

    localStorage.removeItem(
      "sytech_access_token"
    );

    window.location.reload();

  } catch (error) {
    /*
     * Even if the server-side logout request fails, keep the
     * WebSocket stopped. The user can retry sign-out.
     */
    notify(
      "Could not sign out. Please retry.",
      "error"
    );
  }
}


function startAuthenticatedDashboard() {
  const sidebarName = document.getElementById("sidebarUserName");
  const sidebarRole = document.getElementById("sidebarUserRole");
  if (sidebarName) sidebarName.textContent = sessionUser.full_name_omang || "Account";
  if (sidebarRole) sidebarRole.textContent = sessionUser.role || "Workspace";

  // Keep the existing device/recovery DOM and event handlers, but present them in the contextual drawer.
  const drawer = document.getElementById("caseBody");
  const workflow = drawer && drawer.querySelector(".drawer-workflow");
  const detailHeader = document.getElementById("deviceDetailHeader");
  const recoveryPanel = document.getElementById("recoveryWorkflow");
  if (drawer && workflow && detailHeader && detailHeader.parentElement !== drawer) {
    detailHeader.classList.add("lg:col-span-12");
    workflow.insertAdjacentElement("afterend", detailHeader);
  }
  if (drawer && workflow && recoveryPanel && recoveryPanel.parentElement !== drawer) {
    detailHeader.insertAdjacentElement("afterend", recoveryPanel);
    recoveryPanel.classList.add("lg:col-span-12");
  }

  document.getElementById(
    "backupPinAction"
  ).hidden = false;

  document
    .getElementById("authenticatedWorkspace")
    .classList.remove("hidden");

  document
    .getElementById("signOutBtn")
    .classList.remove("hidden");

  document.getElementById(
    "wsStatus"
  ).textContent =
    sessionUser.role === "customer"
      ? "SIGNED IN"
      : "CONNECTING";

  document
    .getElementById("loginModal")
    .classList.add("hidden");

  document
    .querySelectorAll("[data-roles]")
    .forEach(item => {
      item.classList.toggle(
        "hidden",
        !item.dataset.roles
          .split(",")
          .includes(sessionUser.role)
      );
    });

  document.querySelectorAll(".tab-btn").forEach(button => button.classList.remove("active-tab"));
  const initialNavId = {
    customer: "tab-btn-paywall",
    partner_agent: "tab-btn-partner",
    operator: "tab-btn-operator",
    admin: "tab-btn-admin"
  }[sessionUser.role];
  const initialNav = document.getElementById(initialNavId);
  if (initialNav) initialNav.classList.add("active-tab");
  const initialViewId = {
    customer: "view-paywall",
    partner_agent: "view-partner",
    operator: "view-operator",
    admin: "view-admin"
  }[sessionUser.role] || "view-paywall";
  document.querySelectorAll(".tab-content").forEach(view => {
    view.classList.toggle("hidden", view.id !== initialViewId);
  });

  /*
   * Operators/admins get the live event feed.
   * Customers do not need a WebSocket.
   */
  if (["operator", "admin"].includes(sessionUser.role)) {
    wsManualClose = false;
    initWebSocket();
  } else {
    stopWebSocket();
  }

  if (sessionUser.role === "partner_agent") {
    loadPartnerPortal();
  } else if (sessionUser.role === "admin") {
    loadInitialData();
    loadAdminPartners();
  } else {
    loadInitialData().then(() => {
      if (sessionUser && sessionUser.role === "operator") loadOperatorCase();
    });
  }
}


/* ============================================================
   NOTIFICATIONS
============================================================ */

function notify(message, tone = "info") {
  const region =
    document.getElementById("toastRegion");

  if (!region) return;

  const toast =
    document.createElement("div");

  toast.className = "toast-message";

  if (tone === "error") {
    toast.style.borderColor = "#be123c";
  }

  if (tone === "success") {
    toast.style.borderColor = "#047857";
  }

  toast.textContent = message;

  region.appendChild(toast);

  window.setTimeout(
    () => toast.remove(),
    5000
  );
}


/* ============================================================
   WORKFLOW
============================================================ */

function setWorkflow(
  currentStep,
  summary
) {
  const order = [
    "registered",
    "telemetry",
    "review",
    "complete"
  ];

  const currentIndex =
    order.indexOf(currentStep);

  document.getElementById(
    "workflowSummary"
  ).textContent = summary;

  document
    .querySelectorAll(".workflow-step")
    .forEach(step => {

      const stepIndex =
        order.indexOf(
          step.dataset.step
        );

      step.classList.toggle(
        "is-current",
        stepIndex === currentIndex
      );

      step.classList.toggle(
        "is-complete",
        stepIndex < currentIndex
      );
    });
}


/* ============================================================
   CASE HEADER
============================================================ */

function updateCaseHeader(preview) {
  const device =
    currentDevice ||
    preview.device ||
    {};

  const title =
    [
      device.brand,
      device.model
    ]
      .filter(Boolean)
      .join(" ") ||
    "Selected device";

  document.getElementById(
    "selectedDeviceTitle"
  ).textContent =
    device.hardware_identifier
      ? `${title} (${device.hardware_identifier})`
      : title;

  document.getElementById(
    "selectedDeviceOwner"
  ).textContent =
    device.full_name_omang ||
    "Owner details unavailable";

  const badge =
    document.getElementById(
      "caseStatusBadge"
    );

  const lastPing =
    document.getElementById(
      "deviceLastPing"
    );

  if (["missing", "stolen"].includes(String(device.current_status || "").toLowerCase())) {
    badge.className = "px-2.5 py-1 text-xs font-bold rounded-md uppercase tracking-wider bg-rose-950 text-rose-200 border border-rose-800";
    badge.textContent = String(device.current_status).toUpperCase() + " · RECOVERY CASE";
    lastPing.textContent = "A recovery report is open. Check the recovery workflow below for updates.";
    setWorkflow("review", "This device has been reported missing or stolen. Follow the recovery case updates below.");
  } else if (String(device.current_status || "").toLowerCase() === "recovered") {
    badge.className = "px-2.5 py-1 text-xs font-bold rounded-md uppercase tracking-wider bg-emerald-950 text-emerald-200 border border-emerald-800";
    badge.textContent = "RECOVERED";
    lastPing.textContent = "Recovery has been reported. Review the case history below.";
    setWorkflow("complete", "The device has been reported recovered. The case history remains available.");
  } else if (
    device.current_status === "secured" &&
    preview.status !==
      "no_telemetry_yet"
  ) {
    badge.textContent = "SECURED";

    lastPing.textContent =
      "Reset complete; previous demo events remain in history.";

    setWorkflow(
      "registered",
      "Device secured. Previous demo events and receipts are retained."
    );

  } else if (preview.is_settled) {

    badge.className =
      "px-2.5 py-1 text-xs font-bold rounded-md uppercase tracking-wider bg-emerald-950 text-emerald-300 border border-emerald-800 flex items-center gap-1.5";

    badge.innerHTML =
      '<i class="fa-solid fa-circle-check text-xs"></i> DEMO SETTLED';

    lastPing.textContent =
      "Case evidence is available for download.";

    setWorkflow(
      "complete",
      "Demo settlement complete — the evidence record is available."
    );

  } else if (
    preview.status ===
      "no_telemetry_yet"
  ) {

    badge.className =
      "px-2.5 py-1 text-xs font-bold rounded-md uppercase tracking-wider bg-slate-800 text-slate-300 border border-slate-700 flex items-center gap-1.5";

    badge.innerHTML =
      '<i class="fa-solid fa-clock text-xs"></i> AWAITING TELEMETRY';

    lastPing.textContent =
      "No verified event has been received for this device.";

    setWorkflow(
      "registered",
      "Device is registered — wait for telemetry before taking a recovery action."
    );

  } else {

    badge.className =
      "px-2.5 py-1 text-xs font-bold rounded-md uppercase tracking-wider bg-amber-950 text-amber-300 border border-amber-800 flex items-center gap-1.5";

    badge.innerHTML =
      '<i class="fa-solid fa-shield-halved text-xs"></i> EVIDENCE READY FOR REVIEW';

    lastPing.textContent =
      "Telemetry received — select an appropriate resolution option.";

    setWorkflow(
      "review",
      "Telemetry is ready for review — choose a resolution option when authorized."
    );
  }
}


/* ============================================================
   LOGO GESTURE
============================================================ */

function setupLogoGesture() {
  const logo =
    document.getElementById(
      "headerLogo"
    );

  if (!logo) return;

  logo.addEventListener(
    "click",
    () => {
      recordLogoTap();
    }
  );
}


function recordLogoTap() {
  logoTapCount++;

  clearTimeout(
    logoTapTimer
  );

  logoTapTimer =
    setTimeout(() => {
      logoTapCount = 0;
    }, 3000);

  if (logoTapCount >= 5) {
    logoTapCount = 0;
    openMasterPinModal();
  }
}


/* ============================================================
   WEBSOCKET
============================================================ */

/*
 * Cancel any reconnect that is waiting to run.
 */
function clearWebSocketReconnectTimer() {
  if (!wsReconnectTimer) {
    return;
  }

  clearTimeout(
    wsReconnectTimer
  );

  wsReconnectTimer = null;
}


/*
 * Update the WebSocket indicator safely.
 */
function setWebSocketStatus(
  state
) {
  const statusEl =
    document.getElementById(
      "wsStatus"
    );

  if (!statusEl) {
    return;
  }

  if (state === "live") {
    statusEl.innerHTML =
      `<i class="fa-solid fa-wifi text-emerald-400"></i><span>SYSTEM LIVE</span>`;

    return;
  }

  if (state === "connecting") {
    statusEl.innerHTML =
      `<i class="fa-solid fa-wifi text-amber-400"></i><span>CONNECTING</span>`;

    return;
  }

  if (state === "reconnecting") {
    statusEl.innerHTML =
      `<i class="fa-solid fa-wifi text-amber-400"></i><span>RECONNECTING</span>`;

    return;
  }

  if (state === "offline") {
    statusEl.innerHTML =
      `<i class="fa-solid fa-wifi text-rose-400"></i><span>LIVE FEED OFFLINE</span>`;

    return;
  }

  statusEl.textContent =
    sessionUser
      ? "SIGNED IN"
      : "OFFLINE";
}


/*
 * Schedule exactly ONE reconnect.
 *
 * The old app.js allowed every closed socket to call
 * setTimeout(initWebSocket, 4000). If several sockets existed,
 * each one created another connection every four seconds.
 *
 * This function guarantees that only one retry timer can exist.
 */
function scheduleWebSocketReconnect() {
  if (
    wsManualClose ||
    !authToken ||
    !sessionUser ||
    sessionUser.role === "customer"
  ) {
    return;
  }

  if (wsReconnectTimer) {
    return;
  }

  /*
   * Gradual backoff:
   *
   * 4 sec
   * 8 sec
   * 12 sec
   * ...
   * maximum 30 sec
   */
  const delay =
    Math.min(
      WS_BASE_RECONNECT_DELAY *
        Math.max(
          1,
          wsReconnectAttempts + 1
        ),
      WS_MAX_RECONNECT_DELAY
    );

  setWebSocketStatus(
    "reconnecting"
  );

  wsReconnectTimer =
    window.setTimeout(
      () => {
        wsReconnectTimer = null;

        if (
          wsManualClose ||
          !authToken ||
          !sessionUser ||
          sessionUser.role ===
            "customer"
        ) {
          return;
        }

        initWebSocket();

      },
      delay
    );
}


/*
 * Explicitly stop the live feed.
 *
 * This is used during logout, expired sessions, and when a
 * customer account does not require the operator feed.
 */
function stopWebSocket() {
  wsManualClose = true;

  clearWebSocketReconnectTimer();

  /*
   * Invalidates callbacks belonging to the previous socket.
   */
  wsGeneration++;

  const socketToClose = ws;

  ws = null;

  if (
    socketToClose &&
    (
      socketToClose.readyState ===
        WebSocket.OPEN ||
      socketToClose.readyState ===
        WebSocket.CONNECTING
    )
  ) {
    /*
     * Remove handlers first so an intentional close cannot
     * accidentally start another reconnect cycle.
     */
    socketToClose.onopen = null;
    socketToClose.onmessage = null;
    socketToClose.onerror = null;
    socketToClose.onclose = null;

    try {
      socketToClose.close(
        1000,
        "Client closing connection"
      );
    } catch (_) {
      // Socket was already closing/closed.
    }
  }

  wsReconnectAttempts = 0;
}


/*
 * Create the operator/admin WebSocket.
 *
 * IMPORTANT:
 * There may only be one OPEN or CONNECTING socket.
 */
function initWebSocket() {
  if (
    !authToken ||
    !sessionUser ||
    sessionUser.role === "customer"
  ) {
    return;
  }

  /*
   * If we already have a healthy or pending socket,
   * DO NOT create another one.
   */
  if (
    ws &&
    (
      ws.readyState ===
        WebSocket.OPEN ||
      ws.readyState ===
        WebSocket.CONNECTING
    )
  ) {
    return;
  }

  clearWebSocketReconnectTimer();

  wsManualClose = false;

  const wsProto =
    window.location.protocol ===
      "https:"
      ? "wss:"
      : "ws:";

  const wsHost =
    window.location.host ||
    "localhost:8000";

  const wsUrl =
    `${wsProto}//${wsHost}/ws/feed`;

  /*
   * Each socket gets a generation number.
   *
   * If an old socket later fires onclose/onerror after a newer
   * connection exists, its callback is ignored.
   */
  const generation =
    ++wsGeneration;

  setWebSocketStatus(
    "connecting"
  );

  try {
    const socket =
      new WebSocket(
        wsUrl
      );

    ws = socket;


    socket.onopen = () => {
      /*
       * Ignore callbacks from an obsolete socket.
       */
      if (
        generation !==
          wsGeneration ||
        ws !== socket
      ) {
        try {
          socket.close();
        } catch (_) {}

        return;
      }

      /*
       * Authentication is the first WebSocket message expected
       * by the FastAPI endpoint.
       */
      socket.send(
        authToken
      );

      /*
       * A successful connection resets the retry counter.
       */
      wsReconnectAttempts = 0;

      clearWebSocketReconnectTimer();

      setWebSocketStatus(
        "live"
      );
    };


    socket.onmessage = event => {
      if (
        generation !==
          wsGeneration ||
        ws !== socket
      ) {
        return;
      }

      try {
        const payload =
          JSON.parse(
            event.data
          );

        handleIncomingWsEvent(
          payload
        );

      } catch (err) {
        console.error(
          "WS Parse error",
          err
        );
      }
    };


    socket.onerror = error => {
      /*
       * onclose will handle reconnection.
       * Do NOT reconnect from both onerror and onclose.
       */
      if (
        generation !==
          wsGeneration ||
        ws !== socket
      ) {
        return;
      }

      console.warn(
        "WebSocket error",
        error
      );
    };


    socket.onclose = event => {
      /*
       * A stale socket must never control the active connection.
       */
      if (
        generation !==
          wsGeneration
      ) {
        return;
      }

      if (ws === socket) {
        ws = null;
      }

      /*
       * If we deliberately closed it, stop here.
       */
      if (wsManualClose) {
        return;
      }

      if (
        !authToken ||
        !sessionUser ||
        sessionUser.role ===
          "customer"
      ) {
        setWebSocketStatus(
          "offline"
        );

        return;
      }

      wsReconnectAttempts++;

      console.warn(
        `WebSocket closed (${event.code}). Reconnect attempt ${wsReconnectAttempts}.`
      );

      scheduleWebSocketReconnect();
    };

  } catch (err) {
    console.warn(
      "WebSocket connection skipped or not supported:",
      err
    );

    ws = null;

    if (
      !wsManualClose &&
      authToken &&
      sessionUser &&
      sessionUser.role !==
        "customer"
    ) {
      wsReconnectAttempts++;

      scheduleWebSocketReconnect();
    }
  }
}


function handleIncomingWsEvent(
  eventData
) {
  console.log(
    "Incoming Real-time Event:",
    eventData
  );

  if (
    eventData.event ===
      "TELEMETRY_INGRESS"
  ) {

    if (
      eventData.data &&
      Number(
        eventData.data.device_id
      ) ===
        Number(currentDeviceId)
    ) {
      refreshDevicePreviewPreservingDrawer();

      loadOperatorCase();
    }

    if (
      sessionUser.role !==
        "customer"
    ) {
      loadTechnicianHubs();
    }

  } else if (
    eventData.event ===
      "FALSE_ALARM_CLEARED"
  ) {

    if (
      eventData.data &&
      Number(
        eventData.data.device_id
      ) ===
        Number(currentDeviceId)
    ) {
      refreshDevicePreviewPreservingDrawer();
    }

    resetPhoneSimulator();
    resetLaptopSimulator();

  } else if (
    eventData.event ===
      "INVOICE_SETTLED"
  ) {

    if (
      eventData.data &&
      Number(
        eventData.data.device_id
      ) ===
        Number(currentDeviceId)
    ) {
      refreshDevicePreviewPreservingDrawer();
    }
  }
}


/* ============================================================
   ADMIN USERS DIRECTORY
============================================================ */

async function loadUsers() {
  const summary = document.getElementById("usersDirectorySummary");
  const grid = document.getElementById("usersDirectoryGrid");
  const empty = document.getElementById("usersDirectoryEmpty");
  const error = document.getElementById("usersDirectoryError");
  if (!sessionUser || sessionUser.role !== "admin") return;

  if (error) {
    error.textContent = "";
    error.classList.add("hidden");
  }
  if (summary) summary.textContent = "Loading registered users…";

  try {
    const response = await fetch(`${API_BASE}/api/users`);
    if (!response.ok) {
      const payload = await response.json().catch(() => ({}));
      throw new Error(payload.detail || "Could not load registered users.");
    }

    const users = await response.json();
    usersCache = Array.isArray(users) ? users : [];
    renderUsers(usersCache);

    if (summary) {
      const totalDevices = usersCache.reduce((sum, user) => sum + Number(user.device_count || 0), 0);
      summary.textContent = `${usersCache.length} registered users • ${totalDevices} registered devices across these accounts`;
    }
    if (empty) empty.classList.toggle("hidden", usersCache.length > 0);
  } catch (err) {
    usersCache = [];
    if (grid) grid.innerHTML = "";
    if (empty) empty.classList.add("hidden");
    if (summary) summary.textContent = "Users could not be loaded.";
    if (error) {
      error.textContent = err.message || "Could not load registered users.";
      error.classList.remove("hidden");
    }
  }
}

function renderUsers(users) {
  const grid = document.getElementById("usersDirectoryGrid");
  const empty = document.getElementById("usersDirectoryEmpty");
  if (!grid) return;

  grid.innerHTML = "";
  if (empty) empty.classList.toggle("hidden", users.length > 0);
  if (!users.length) return;

  const table = document.createElement("table");
  table.className = "data-table";
  table.innerHTML = `
    <thead><tr>
      <th>Customer / Agent</th><th>Primary contact</th><th>Alternative contact</th>
      <th>Role</th><th>Devices</th><th>Registered</th><th></th>
    </tr></thead><tbody></tbody>`;
  const body = table.querySelector("tbody");

  users.forEach(user => {
    const row = document.createElement("tr");
    row.className = "data-row";
    row.tabIndex = 0;
    row.setAttribute("role", "button");
    const created = user.created_at ? new Date(user.created_at).toLocaleDateString() : "—";
    const role = String(user.role || "customer").toLowerCase();
    row.innerHTML = `
      <td><strong>${escapeHtml(user.full_name_omang || "Unnamed account")}</strong><small>Account #${escapeHtml(user.user_id)}</small></td>
      <td>${escapeHtml(user.primary_contact || "—")}</td>
      <td>${escapeHtml(user.alt_contact || "—")}</td>
      <td><span class="table-badge role-${escapeHtml(role)}">${escapeHtml(role)}</span></td>
      <td><strong>${Number(user.device_count || 0)}</strong></td>
      <td>${escapeHtml(created)}</td>
      <td><button type="button" class="table-action view-user-devices">View devices</button></td>`;
    row.addEventListener("click", () => openUserDetail(user.user_id));
    row.addEventListener("keydown", event => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        openUserDetail(user.user_id);
      }
    });
    row.querySelector(".view-user-devices").addEventListener("click", event => {
      event.stopPropagation();
      showDevicesForUser(user.user_id);
    });
    body.appendChild(row);
  });

  grid.appendChild(table);
}

function openUserDetail(userId) {
  const user = usersCache.find(item => Number(item.user_id) === Number(userId));
  if (!user) return;
  const drawer = document.getElementById("userDetailDrawer");
  const backdrop = document.getElementById("userDetailBackdrop");
  const content = document.getElementById("userDetailContent");
  if (!drawer || !backdrop || !content) return;

  const devices = deviceCache.filter(device => Number(device.user_id) === Number(userId));
  const created = user.created_at ? new Date(user.created_at).toLocaleString() : "Not available";
  content.innerHTML = `
    <div class="user-profile-card">
      <div class="user-avatar"><i class="fa-solid fa-user"></i></div>
      <div><h3>${escapeHtml(user.full_name_omang || "Unnamed account")}</h3><p>Account #${escapeHtml(user.user_id)}</p></div>
    </div>
    <div class="user-detail-list">
      <div><span>Primary contact</span><strong>${escapeHtml(user.primary_contact || "—")}</strong></div>
      <div><span>Alternative contact</span><strong>${escapeHtml(user.alt_contact || "—")}</strong></div>
      <div><span>Account role</span><strong>${escapeHtml(user.role || "customer")}</strong></div>
      <div><span>Registered</span><strong>${escapeHtml(created)}</strong></div>
      <div><span>Registered devices</span><strong>${devices.length}</strong></div>
    </div>
    <div class="drawer-device-list">
      <div class="flex items-center justify-between"><h4>Associated devices</h4><span>${devices.length} total</span></div>
      ${devices.length ? devices.map(device => `
        <button type="button" class="drawer-device-item" data-device-id="${escapeHtml(device.device_id)}">
          <span><strong>${escapeHtml([device.brand, device.model].filter(Boolean).join(" ") || "Device")}</strong><small>${escapeHtml(device.hardware_identifier || "No hardware identifier")}</small></span>
          <i class="fa-solid fa-chevron-right"></i>
        </button>`).join("") : '<p class="text-xs text-slate-500 py-3">No devices registered to this account.</p>'}
    </div>
    <button type="button" id="userDrawerViewDevices" class="drawer-primary-action">Open this customer's devices</button>`;

  content.querySelectorAll(".drawer-device-item").forEach(button => {
    button.addEventListener("click", () => {
      const deviceId = Number(button.dataset.deviceId);
      closeUserDetail();
      switchTab("paywall");
      selectRegisteredDevice(deviceId);
    });
  });
  document.getElementById("userDrawerViewDevices").addEventListener("click", () => {
    closeUserDetail();
    showDevicesForUser(userId);
  });

  backdrop.classList.remove("hidden");
  drawer.classList.add("is-open");
  drawer.setAttribute("aria-hidden", "false");
}

function closeUserDetail() {
  const drawer = document.getElementById("userDetailDrawer");
  const backdrop = document.getElementById("userDetailBackdrop");
  if (drawer) {
    drawer.classList.remove("is-open");
    drawer.setAttribute("aria-hidden", "true");
  }
  if (backdrop) backdrop.classList.add("hidden");
}

function filterUsers(query) {
  const needle = String(query || "").trim().toLowerCase();
  if (!needle) {
    renderUsers(usersCache);
    return;
  }

  const filtered = usersCache.filter(user =>
    [
      user.user_id,
      user.full_name_omang,
      user.primary_contact,
      user.alt_contact,
      user.role
    ].some(value => String(value == null ? "" : value).toLowerCase().includes(needle))
  );
  renderUsers(filtered);
}

async function showDevicesForUser(userId) {
  const user = usersCache.find(item => Number(item.user_id) === Number(userId));
  const devices = deviceCache.filter(device => Number(device.user_id) === Number(userId));

  switchTab("paywall");
  const search = document.getElementById("deviceRegistrySearch");
  if (search) search.value = "";

  if (devices.length > 0) {
    await selectRegisteredDevice(devices[0].device_id);
  }

  // selectRegisteredDevice refreshes the full registry; restore this user's scoped view.
  renderDeviceRegistry(devices);
  const summary = document.getElementById("deviceRegistrySummary");
  if (summary) {
    summary.textContent = `${devices.length} device(s) registered to ${user ? user.full_name_omang : "this user"}`;
  }

  if (devices.length === 0) {
    notify("This user has no registered devices.", "info");
  }
}


/* ============================================================
   RESPONSIVE NAVIGATION AND DASHBOARD SUMMARY
============================================================ */

function toggleSidebar(open) {
  const sidebar = document.getElementById("appSidebar");
  const scrim = document.getElementById("sidebarScrim");
  if (!sidebar || !scrim) return;
  sidebar.classList.toggle("is-open", Boolean(open));
  scrim.classList.toggle("hidden", !open);
  document.body.classList.toggle("sidebar-open", Boolean(open));
}

function closeDeviceDrawer() {
  const drawer = document.getElementById("caseBody");
  const backdrop = document.getElementById("detailDrawerBackdrop");
  if (drawer) drawer.classList.add("hidden");
  if (backdrop) backdrop.classList.add("hidden");
}

function refreshDevicePreviewPreservingDrawer() {
  const drawer = document.getElementById("caseBody");
  const wasOpen = Boolean(drawer && !drawer.classList.contains("hidden"));
  if (currentDeviceId) return loadDevicePreview(currentDeviceId, wasOpen);
}

async function openRecoveryCases() {
  switchTab("customer-recovery");
  await loadCustomerRecoveryCases();
}

async function loadCustomerRecoveryCases() {
  const tableHost = document.getElementById("customerRecoveryTable");
  const empty = document.getElementById("customerRecoveryEmpty");
  const summary = document.getElementById("customerRecoverySummary");
  if (!tableHost || !sessionUser) return;

  if (summary) summary.textContent = "Loading your active cases…";
  if (empty) empty.classList.add("hidden");
  try {
    const response = await fetch(`${API_BASE}/api/recovery-cases`);
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.detail || "Could not load recovery cases.");
    }
    const cases = await response.json();
    recoveryCaseCache = Array.isArray(cases) ? cases : [];
    const activeCases = recoveryCaseCache.filter(item =>
      ["OPEN", "INVESTIGATING"].includes(String(item.case_status || "").toUpperCase())
    );
    if (summary) summary.textContent = `${activeCases.length} active recovery case${activeCases.length === 1 ? "" : "s"}`;
    tableHost.innerHTML = "";
    if (empty) empty.classList.toggle("hidden", activeCases.length > 0);
    if (!activeCases.length) return;

    const table = document.createElement("table");
    table.className = "data-table recovery-data-table";
    table.innerHTML = `
      <thead><tr><th>Case</th><th>Device</th><th>Incident</th><th>Status</th><th>Reported</th><th>Last known location</th><th></th></tr></thead>
      <tbody></tbody>`;
    const body = table.querySelector("tbody");
    activeCases.forEach(item => {
      const row = document.createElement("tr");
      row.className = "data-row";
      const deviceName = [item.brand, item.model].filter(Boolean).join(" ") || `Device #${item.device_id}`;
      row.innerHTML = `
        <td><strong>#${escapeHtml(item.case_id)}</strong></td>
        <td><strong>${escapeHtml(deviceName)}</strong><small>${escapeHtml(item.hardware_identifier || "")}</small></td>
        <td><span class="table-badge status-${String(item.incident_type || "").toLowerCase()}">${escapeHtml(item.incident_type || "—")}</span></td>
        <td><span class="table-badge">${escapeHtml(item.case_status || "—")}</span></td>
        <td>${escapeHtml(item.opened_at ? new Date(item.opened_at).toLocaleDateString() : "—")}</td>
        <td>${escapeHtml(item.last_seen_location || "Not provided")}</td>
        <td><button type="button" class="table-action">View device</button></td>`;
      row.querySelector("button").addEventListener("click", () => {
        switchTab("paywall");
        selectRegisteredDevice(item.device_id);
      });
      body.appendChild(row);
    });
    tableHost.appendChild(table);
  } catch (error) {
    if (summary) summary.textContent = "Recovery cases could not be loaded.";
    tableHost.innerHTML = `<p class="rounded-lg border border-rose-900 bg-rose-950/30 p-4 text-xs text-rose-300">${escapeHtml(error.message || "Could not load recovery cases.")}</p>`;
  }
}

function openRecoveryQueue() {
  switchTab("paywall");
  document.querySelectorAll(".tab-btn").forEach(button => button.classList.remove("active-tab"));
  const queueNav = document.getElementById("tab-btn-recovery-queue");
  if (queueNav) queueNav.classList.add("active-tab");
  const firstDevice = currentDeviceId || (deviceCache[0] && deviceCache[0].device_id);
  if (firstDevice) {
    selectRegisteredDevice(firstDevice).then(() => {
      const queue = document.getElementById("staffRecoveryQueue");
      if (queue) queue.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  } else {
    notify("No registered devices are available for the recovery queue.", "info");
  }
}

function openSubscriptionBilling() {
  switchTab("paywall");
  document.querySelectorAll(".tab-btn").forEach(button => button.classList.remove("active-tab"));
  const billingNav = document.getElementById("tab-btn-customer-billing");
  if (billingNav) billingNav.classList.add("active-tab");
  const firstDevice = currentDeviceId || (deviceCache[0] && deviceCache[0].device_id);
  if (firstDevice) {
    selectRegisteredDevice(firstDevice).then(() => {
      const billing = document.getElementById("subscriptionBillingSection");
      if (billing) billing.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  } else {
    notify("Register a device to view its available subscription and billing options.", "info");
  }
}

function updateDashboardKpis(devices = deviceCache) {
  const list = Array.isArray(devices) ? devices : [];
  const statusOf = d => String(d.current_status || "").toLowerCase();
  const enrollmentOf = d => String(d.enrollment_status || (d.enrollment && d.enrollment.enrollment_status) || "").toUpperCase();
  const protectionOf = d => String(d.protection_status || (d.enrollment && d.enrollment.protection_status) || "").toUpperCase();

  const hasEnrollmentMetadata = list.some(d =>
    Object.prototype.hasOwnProperty.call(d, "enrollment_status") ||
    Object.prototype.hasOwnProperty.call(d, "protection_status") ||
    Boolean(d.enrollment)
  );
  // A device is counted as protected only when the enrollment subsystem
  // reports one of its explicit verified protection states. A device's
  // generic current_status is not proof of platform enrollment.
  const protectedCount = list.filter(d =>
    ["STANDARD_ACTIVE", "PLATFORM_MANAGED_VERIFIED"].includes(protectionOf(d))
  ).length;
  const missingCount = list.filter(d =>
    ["missing", "stolen"].includes(statusOf(d))
  ).length;
  const recoveredCount = list.filter(d => statusOf(d) === "recovered").length;
  const pendingCount = list.filter(d =>
    ["PENDING", "PENDING_DEVICE_SETUP", "AWAITING_PLATFORM_PROVISIONING", "NOT_VERIFIED", "PENDING_VERIFICATION"].includes(enrollmentOf(d))
  ).length;

  const values = {
    kpiProtected: hasEnrollmentMetadata ? protectedCount : "—",
    kpiMissing: missingCount,
    kpiRecovered: recoveredCount,
    kpiPending: hasEnrollmentMetadata ? pendingCount : "—"
  };
  Object.entries(values).forEach(([id, value]) => {
    const el = document.getElementById(id);
    if (el) el.textContent = String(value);
  });

  fetch(`${API_BASE}/api/recovery-cases`)
    .then(response => response.ok ? response.json() : Promise.reject(new Error("Recovery metrics unavailable")))
    .then(cases => {
      const rows = Array.isArray(cases) ? cases : [];
      const active = rows.filter(item => ["OPEN", "INVESTIGATING"].includes(String(item.case_status || "").toUpperCase())).length;
      const recovered = rows.filter(item => String(item.case_status || "").toUpperCase() === "RECOVERED").length;
      const missingEl = document.getElementById("kpiMissing");
      const recoveredEl = document.getElementById("kpiRecovered");
      if (missingEl) missingEl.textContent = String(active);
      if (recoveredEl) recoveredEl.textContent = String(recovered);
    })
    .catch(() => {});
}


/* ============================================================
   TAB SWITCHING
============================================================ */

function switchTab(tabId) {
  closeDeviceDrawer();
  closeUserDetail();

  document
    .querySelectorAll(
      ".tab-content"
    )
    .forEach(el =>
      el.classList.add(
        "hidden"
      )
    );

  document
    .querySelectorAll(
      ".tab-btn"
    )
    .forEach(el =>
      el.classList.remove(
        "active-tab"
      )
    );

  const targetView =
    document.getElementById(
      `view-${tabId}`
    );

  let navId = `tab-btn-${tabId}`;
  if (tabId === "paywall") {
    navId = sessionUser && sessionUser.role === "customer"
      ? "tab-btn-paywall"
      : "tab-btn-device-registry";
  }
  if (tabId === "customer-recovery") navId = "tab-btn-customer-recovery";
  const targetBtn = document.getElementById(navId);

  if (targetView) {
    targetView.classList.remove(
      "hidden"
    );
  }

  if (targetBtn) {
    targetBtn.classList.add(
      "active-tab"
    );
  }

  if (window.matchMedia("(max-width: 760px)").matches) {
    toggleSidebar(false);
  }

  if (tabId === "users" && sessionUser && sessionUser.role === "admin") {
    loadUsers();
  }

  if (
    tabId === "technician"
  ) {
    if (
      sessionUser.role !==
        "customer"
    ) {
      loadTechnicianHubs();
    }
  }

  if (
    tabId === "operator"
  ) {
    loadOperatorCase();
  }
}


/* ============================================================
   REGISTERED DEVICE REGISTRY
============================================================ */

function formatDeviceStatus(
  status
) {
  const value =
    String(
      status || "registered"
    ).replaceAll(
      "_",
      " "
    );

  return value.replace(
    /\b\w/g,
    char =>
      char.toUpperCase()
  );
}


function renderDeviceRegistry(devices = deviceCache) {
  const grid = document.getElementById("deviceRegistryGrid");
  const empty = document.getElementById("deviceRegistryEmpty");
  const summary = document.getElementById("deviceRegistrySummary");
  if (!grid || !empty || !summary) return;

  grid.innerHTML = "";
  const list = Array.isArray(devices) ? devices : [];
  empty.classList.toggle("hidden", list.length > 0);
  summary.textContent = `${list.length} registered device${list.length === 1 ? "" : "s"} visible to this account.`;
  if (!list.length) return;

  const table = document.createElement("table");
  table.className = "data-table device-data-table";
  table.innerHTML = `
    <thead><tr>
      <th>Device</th><th>Owner</th><th>Hardware identifier</th>
      <th>Status</th><th>Protection tier</th><th></th>
    </tr></thead><tbody></tbody>`;
  const body = table.querySelector("tbody");

  list.forEach(device => {
    const row = document.createElement("tr");
    row.className = "data-row";
    row.tabIndex = 0;
    row.setAttribute("role", "button");

    const deviceName = [device.brand, device.model].filter(Boolean).join(" ") || `Device #${device.device_id}`;
    const rawStatus = String(device.current_status || "registered").toLowerCase();
    const protection = String(device.protection_status || (device.enrollment && device.enrollment.protection_status) || "").toUpperCase();
    const enrollmentTier = String(device.enrollment_tier || device.tier || (device.enrollment && device.enrollment.tier) || "").toLowerCase();
    const status = ["missing", "stolen", "recovered"].includes(rawStatus)
      ? rawStatus
      : (["ACTIVE", "PROTECTED", "VERIFIED"].includes(protection) || rawStatus === "protected" ? "protected" : rawStatus);
    const tier = enrollmentTier === "fully_managed" ? "Maximum Managed" : enrollmentTier === "standard" ? "Standard" : "—";

    row.innerHTML = `
      <td><strong>${escapeHtml(deviceName)}</strong><small>Device #${escapeHtml(device.device_id)} · ${escapeHtml(device.device_type || "Device")}</small></td>
      <td>${escapeHtml(device.full_name_omang || "Unknown owner")}</td>
      <td class="mono-cell">${escapeHtml(device.hardware_identifier || "—")}</td>
      <td><span class="table-badge status-${escapeHtml(status)}">${escapeHtml(status.replaceAll("_", " ").toUpperCase())}</span></td>
      <td><span class="tier-badge">${escapeHtml(tier)}</span></td>
      <td><button type="button" class="table-action">View details <i class="fa-solid fa-arrow-up-right-from-square"></i></button></td>`;

    row.addEventListener("click", () => selectRegisteredDevice(device.device_id));
    row.addEventListener("keydown", event => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        selectRegisteredDevice(device.device_id);
      }
    });
    body.appendChild(row);
  });

  grid.appendChild(table);
}

function filterDeviceRegistry(
  query
) {
  const needle =
    String(
      query || ""
    )
      .trim()
      .toLowerCase();

  if (!needle) {
    renderDeviceRegistry(
      deviceCache
    );

    return;
  }

  const filtered =
    deviceCache.filter(
      device =>
        [
          device.device_id,
          device.brand,
          device.model,
          device.hardware_identifier,
          device.device_type,
          device.current_status,
          device.full_name_omang,
          device.owner_primary_contact
        ].some(
          value =>
            String(
              value == null ? "" : value
            )
              .toLowerCase()
              .includes(
                needle
              )
        )
    );

  renderDeviceRegistry(
    filtered
  );
}


async function selectRegisteredDevice(
  deviceId
) {
  currentDeviceId =
    Number(deviceId);

  currentDevice =
    deviceCache.find(
      device =>
        Number(
          device.device_id
        ) ===
        currentDeviceId
    ) || null;

  const selector =
    document.getElementById(
      "deviceSelector"
    );

  if (selector) {
    selector.value =
      String(
        currentDeviceId
      );
  }

  renderDeviceRegistry(
    deviceCache
  );

  await loadDevicePreview(
    currentDeviceId
  );
}/* ============================================================
   INITIAL DEVICE LOADING
============================================================ */

async function loadInitialData() {
  try {
    const res =
      await fetch(
        `${API_BASE}/api/devices`
      );

    if (!res.ok) {
      throw new Error(
        "Could not load devices"
      );
    }

    const devices =
      await res.json();

    deviceCache =
      Array.isArray(devices)
        ? devices
        : [];

    updateDashboardKpis(deviceCache);

    renderDeviceRegistry(
      deviceCache
    );

    document
      .getElementById(
        "emptyDeviceNotice"
      )
      .classList.toggle(
        "hidden",
        deviceCache.length > 0
      );

    const selector =
      document.getElementById(
        "deviceSelector"
      );

    selector.innerHTML = "";

    deviceCache.forEach(
      d => {
        const opt =
          document.createElement(
            "option"
          );

        opt.value =
          d.device_id;

        opt.textContent =
          `${d.brand || ""} ${d.model || ""} (${d.hardware_identifier || "No identifier"})`;

        selector.appendChild(
          opt
        );
      }
    );

    if (
      deviceCache.length > 0
    ) {

      const selected =
        deviceCache.find(
          d =>
            Number(
              d.device_id
            ) ===
            Number(
              currentDeviceId
            )
        ) ||
        deviceCache[0];

      currentDeviceId =
        selected.device_id;

      currentDevice =
        selected;

      selector.value =
        String(
          currentDeviceId
        );

      renderDeviceRegistry(
        deviceCache
      );

      loadDevicePreview(
        currentDeviceId,
        false
      );

    } else {

      currentDevice = null;
      currentDeviceId = null;

      document
        .getElementById(
          "caseBody"
        )
        .classList.add(
          "hidden"
        );

      document.getElementById(
        "selectedDeviceTitle"
      ).textContent =
        "No device selected";

      document.getElementById(
        "selectedDeviceOwner"
      ).textContent =
        sessionUser.full_name_omang;

      document.getElementById(
        "caseStatusBadge"
      ).textContent =
        "NO DEVICES";

      document.getElementById(
        "deviceLastPing"
      ).textContent =
        "Register your first device to begin.";

      setWorkflow(
        "registered",
        "No devices are registered yet. Choose Register Device to begin."
      );
    }


    // Populate user select
    const ocrUserSelect =
      document.getElementById(
        "ocrUserIdSelect"
      );

    if (ocrUserSelect) {

      ocrUserSelect.innerHTML =
        "";

      const uniqueUsers = {
        [sessionUser.user_id]:
          sessionUser.full_name_omang
      };

      const ownOption =
        document.createElement(
          "option"
        );

      ownOption.value =
        sessionUser.user_id;

      ownOption.textContent =
        `${sessionUser.full_name_omang} (Your account)`;

      ocrUserSelect.appendChild(
        ownOption
      );

      deviceCache.forEach(
        d => {

          if (
            d.user_id &&
            !uniqueUsers[
              d.user_id
            ]
          ) {

            const ownerName =
              d.full_name_omang ||
              `User ID #${d.user_id}`;

            uniqueUsers[
              d.user_id
            ] = ownerName;

            const uOpt =
              document.createElement(
                "option"
              );

            uOpt.value =
              d.user_id;

            uOpt.textContent =
              `${ownerName} (User ID #${d.user_id})`;

            ocrUserSelect.appendChild(
              uOpt
            );
          }
        }
      );
    }


    if (
      sessionUser.role !==
      "customer"
    ) {
      loadTechnicianHubs();
    }

  } catch (err) {

    console.error(
      "Failed to load initial data",
      err
    );

    setWorkflow(
      "registered",
      "The device list could not be loaded. Check the server connection and try again."
    );

    notify(
      "Could not load the device list.",
      "error"
    );
  }
}


function refreshCurrentDevice() {
  if (currentDeviceId) {
    loadDevicePreview(
      currentDeviceId
    );
  }
}


/* TWO-WAY MISSING / STOLEN RECOVERY WORKFLOW */
async function loadRecoveryWorkflow(deviceId) {
  const panel = document.getElementById("recoveryWorkflow");
  if (!panel || !deviceId || !sessionUser) return;
  panel.classList.remove("hidden");
  const staff = ["operator", "admin"].includes(sessionUser.role);
  document.getElementById("ownerRecoveryControls").classList.toggle("hidden", staff);
  document.getElementById("staffRecoveryQueue").classList.toggle("hidden", !staff);
  try {
    const response = await fetch(API_BASE + "/api/devices/" + deviceId + "/recovery-cases");
    if (!response.ok) throw new Error("Could not load recovery history.");
    const cases = await response.json();
    const history = document.getElementById("recoveryCaseHistory");
    const activeBox = document.getElementById("activeRecoveryCase");
    history.replaceChildren(); activeBox.replaceChildren();
    const active = cases.find(x => ["OPEN", "INVESTIGATING"].includes(x.case_status));
    if (active) {
      activeBox.classList.remove("hidden");
      const title = document.createElement("p");
      title.className = "font-bold text-amber-200";
      title.textContent = active.incident_type + " report · Case #" + active.case_id + " · " + active.case_status;
      const detail = document.createElement("p");
      detail.className = "mt-1 text-xs text-slate-300";
      detail.textContent = [active.last_seen_location, active.incident_description].filter(Boolean).join(" — ") || "No additional details supplied.";
      activeBox.append(title, detail);
      if (!staff) {
        const recover = document.createElement("button");
        recover.type = "button"; recover.className = "mt-3 rounded-lg bg-emerald-700 px-3 py-2 text-xs font-bold text-white";
        recover.textContent = "I have recovered this device";
        recover.onclick = () => reportDeviceRecovered(active.case_id);
        activeBox.append(recover);
      }
    } else activeBox.classList.add("hidden");
    if (!cases.length) {
      const empty = document.createElement("p"); empty.className = "text-xs text-slate-500";
      empty.textContent = "No recovery reports recorded for this device."; history.append(empty);
    } else {
      for (const item of cases) {
      const row = document.createElement("div"); row.className = "rounded-lg border border-slate-800 bg-slate-950/70 p-3";
      const heading = document.createElement("p"); heading.className = "text-xs font-bold text-slate-200";
      heading.textContent = "Case #" + item.case_id + " · " + item.incident_type + " · " + item.case_status;
      const date = document.createElement("p"); date.className = "mt-1 text-[11px] text-slate-500";
      date.textContent = "Reported: " + (item.opened_at ? new Date(item.opened_at).toLocaleString() : "Date unavailable");
      row.append(heading, date);
      const reportButton = document.createElement("button");
      reportButton.type = "button";
      reportButton.className = "mt-3 rounded-lg border border-cyan-800 px-3 py-2 text-xs font-semibold text-cyan-200";
      reportButton.textContent = "Download forensic case snapshot";
      reportButton.onclick = () => downloadCaseForensicPdf(item.case_id);
      row.append(reportButton);
      try {
        const detailResponse = await fetch(API_BASE + "/api/recovery-cases/" + item.case_id);
        if (detailResponse.ok) {
          const detail = await detailResponse.json();
          (detail.events || []).forEach(event => {
            const line = document.createElement("p");
            line.className = "mt-2 border-l border-slate-700 pl-2 text-[11px] text-slate-400";
            line.textContent = (event.event_type || "UPDATE").replaceAll("_", " ") + " · " +
              (event.actor_name || "SYTECH") + " · " +
              (event.created_at ? new Date(event.created_at).toLocaleString() : "") +
              (event.message ? " — " + event.message : "");
            row.append(line);
          });
        }
      } catch (_) { /* Keep the case summary visible if event history is temporarily unavailable. */ }
      history.append(row);
      }
    }
    if (staff) await loadStaffRecoveryQueue();
  } catch (error) { notify(error.message || "Could not load recovery cases.", "error"); }
}

async function createRecoveryCase(incidentType) {
  if (!currentDeviceId || sessionUser?.role !== "customer") return;
  const description = document.getElementById("recoveryDescription").value.trim();
  const location = document.getElementById("recoveryLastSeenLocation").value.trim();
  if (!window.confirm(incidentType === "STOLEN" ? "Confirm you are reporting this device as stolen." : "Confirm this device is missing.")) return;
  try {
    const response = await fetch(API_BASE + "/api/devices/" + currentDeviceId + "/recovery-cases", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ incident_type: incidentType, description: description, last_seen_location: location || null })
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.detail || "Could not open recovery case.");
    notify("Recovery case #" + data.case_id + " recorded.", "success");
    document.getElementById("recoveryDescription").value = "";
    document.getElementById("recoveryLastSeenLocation").value = "";
    await loadRecoveryWorkflow(currentDeviceId); await loadInitialData();
  } catch (error) { notify(error.message, "error"); }
}

async function reportDeviceRecovered(caseId) {
  const message = window.prompt("Add a note confirming how the device was recovered:", "Device recovered by the owner.");
  if (!message || !message.trim()) return;
  try {
    const response = await fetch(API_BASE + "/api/recovery-cases/" + caseId + "/recover", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: message.trim() })
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.detail || "Could not update recovery case.");
    notify("Device recovery has been recorded.", "success");
    await loadRecoveryWorkflow(currentDeviceId); await loadInitialData();
  } catch (error) { notify(error.message, "error"); }
}

async function loadStaffRecoveryQueue() {
  const target = document.getElementById("staffRecoveryCases");
  if (!target || !["operator", "admin"].includes(sessionUser?.role)) return;
  try {
    const response = await fetch(API_BASE + "/api/recovery-cases");
    if (!response.ok) throw new Error("Could not load recovery queue.");
    const cases = await response.json(); target.replaceChildren();
    const open = cases.filter(x => ["OPEN", "INVESTIGATING"].includes(x.case_status));
    if (!open.length) {
      const empty = document.createElement("p"); empty.className = "text-xs text-slate-500";
      empty.textContent = "There are no open recovery cases."; target.append(empty); return;
    }
    open.forEach(item => {
      const card = document.createElement("div"); card.className = "rounded-lg border border-slate-800 bg-slate-950 p-3";
      const title = document.createElement("p"); title.className = "text-xs font-bold text-white";
      title.textContent = "#" + item.case_id + " · " + item.incident_type + " · " + (item.brand || "") + " " + (item.model || "");
      const owner = document.createElement("p"); owner.className = "mt-1 text-xs text-slate-400";
      owner.textContent = "Owner: " + (item.owner_name || "Unknown") + " · " + item.case_status;
      card.append(title, owner);
      if (item.case_status === "OPEN") {
        const button = document.createElement("button"); button.className = "mt-2 mr-2 rounded bg-amber-800 px-2 py-1 text-[11px] font-bold text-white";
        button.textContent = "Mark investigating"; button.onclick = () => updateRecoveryCaseStatus(item.case_id, "INVESTIGATING"); card.append(button);
      }
      const recovered = document.createElement("button");
      recovered.className = "mt-2 rounded bg-emerald-800 px-2 py-1 text-[11px] font-bold text-white";
      recovered.textContent = "Confirm recovered";
      recovered.onclick = () => updateRecoveryCaseStatus(item.case_id, "RECOVERED");
      card.append(recovered);
      target.append(card);
    });
  } catch (error) { notify(error.message, "error"); }
}

async function updateRecoveryCaseStatus(caseId, status) {
  const message = window.prompt("Add an audit note for this status change:", "Case status updated to " + status + ".");
  if (!message || !message.trim()) return;
  try {
    const response = await fetch(API_BASE + "/api/recovery-cases/" + caseId + "/status", {
      method: "PATCH", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: status, message: message.trim() })
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.detail || "Could not update case.");
    notify("Case #" + caseId + " updated.", "success");
    await loadRecoveryWorkflow(currentDeviceId);
  } catch (error) { notify(error.message, "error"); }
}


/* ============================================================
   DEVICE PREVIEW
============================================================ */

async function loadDevicePreview(
  deviceId,
  openDrawer = true
) {
  if (!deviceId) return;

  const request =
    ++previewRequest;

  currentDeviceId =
    parseInt(deviceId);

  currentDevice =
    deviceCache.find(
      device =>
        Number(
          device.device_id
        ) ===
        Number(
          currentDeviceId
        )
    ) || null;

  renderDeviceRegistry(
    deviceCache
  );

  const caseBody =
    document.getElementById(
      "caseBody"
    );

  caseBody.classList.add(
    "hidden"
  );
  const drawerBackdrop = document.getElementById("detailDrawerBackdrop");
  if (drawerBackdrop) drawerBackdrop.classList.add("hidden");

  const selector =
    document.getElementById(
      "deviceSelector"
    );

  if (selector) {
    selector.value =
      String(
        currentDeviceId
      );
  }

  try {

    const res =
      await fetch(
        `${API_BASE}/api/devices/${currentDeviceId}/preview`
      );

    if (!res.ok) {

      let message =
        "Could not load device preview";

      try {
        const errorData =
          await res.json();

        message =
          errorData.detail ||
          message;

      } catch (_) {
        // Ignore JSON parsing failure
      }

      throw new Error(
        message
      );
    }

    const data =
      await res.json();

    if (
      request !==
      previewRequest
    ) {
      return;
    }

    if (data.device) {
      currentDevice = {
        ...currentDevice,
        ...data.device
      };
    }

    currentPreview = data;

    updateCaseHeader(data);

    loadRecoveryWorkflow(currentDeviceId);

    renderDeviceRegistry(
      deviceCache
    );


    const baseFee =
      Number(
        (
          currentDevice &&
          currentDevice.success_fee_calculated
        ) || 0
      );

    const registrationFee =
      (
        currentDevice &&
        currentDevice.is_registration_paid
      )
        ? 0
        : 50;


    document.getElementById(
      "receiptStore"
    ).textContent =
      "Unverified";

    document.getElementById(
      "receiptPrice"
    ).textContent =
      `BWP ${Number(
        (
          currentDevice &&
          currentDevice.purchase_price_bwp
        ) || 0
      ).toFixed(2)}`;

    document.getElementById(
      "regFeeStatus"
    ).textContent =
      registrationFee
        ? "P50.00 deferred"
        : "Demo registration settled";

    document.getElementById(
      "optionATotalDisplay"
    ).textContent =
      `BWP ${(baseFee + registrationFee).toFixed(2)}`;

    document.getElementById(
      "optionABaseFee"
    ).textContent =
      `P${baseFee.toFixed(2)}`;

    document.getElementById(
      "optionADeferredFee"
    ).textContent =
      `P${registrationFee.toFixed(2)}`;

    document.getElementById(
      "optionBTotalDisplay"
    ).textContent =
      `BWP ${(50 + registrationFee).toFixed(2)}`;

    document.getElementById(
      "optionBDeferredFee"
    ).textContent =
      `P${registrationFee.toFixed(2)}`;


    const photoEl =
      document.getElementById(
        "suspectPhotoImg"
      );

    const photoOverlay =
      document.getElementById(
        "photoLockOverlay"
      );

    const nameEl =
      document.getElementById(
        "suspectNameText"
      );

    const phoneEl =
      document.getElementById(
        "suspectPhoneText"
      );

    const carrierEl =
      document.getElementById(
        "suspectCarrierText"
      );

    const imsiEl =
      document.getElementById(
        "suspectImsiText"
      );

    const bssidEl =
      document.getElementById(
        "suspectBssidText"
      );

    const badgeEl =
      document.getElementById(
        "settlementBadge"
      );

    const unlockedBanner =
      document.getElementById(
        "unlockedDossierBanner"
      );

    const downloadBtn =
      document.getElementById(
        "downloadAffidavitBtn"
      );

    const socialContainer =
      document.getElementById(
        "socialLinksContainer"
      );


    photoEl.removeAttribute(
      "src"
    );

    imsiEl.textContent =
      "Unavailable before demo settlement";

    bssidEl.textContent =
      "Unavailable before demo settlement";

    socialContainer.textContent =
      "Simulated links unavailable before demo settlement";

    downloadBtn.onclick = null;

    downloadBtn.removeAttribute(
      "href"
    );

    document.getElementById(
      "faceMatchConfidence"
    ).textContent =
      "No verified face match";


    /* ========================================================
       SETTLED
    ======================================================== */

    if (data.is_settled) {

      badgeEl.innerHTML =
        `<span class="px-3 py-1 rounded-full text-xs font-semibold bg-emerald-950 text-emerald-300 border border-emerald-800 flex items-center gap-1.5">
          <i class="fa-solid fa-unlock"></i>
          SIMULATED RESULTS UNLOCKED
        </span>`;

      photoEl.classList.remove(
        "blur-md"
      );

      photoEl.src =
        data.photo_url || "";

      photoOverlay.classList.add(
        "hidden"
      );

      nameEl.textContent =
        data.suspect_name ||
        "No suspect identity";

      nameEl.classList.remove(
        "text-amber-400"
      );

      nameEl.classList.add(
        "text-emerald-400"
      );

      phoneEl.textContent =
        data.phone_number ||
        "Not provided";

      carrierEl.textContent =
        data.carrier
          ? `(${data.carrier})`
          : "";

      imsiEl.textContent =
        data.imsi ||
        "Not provided";

      bssidEl.textContent =
        data.wifi_bssid ||
        "Not provided";


      socialContainer.innerHTML =
        "";

      (
        data.social_links ||
        []
      ).forEach(link => {

        if (
          !/^https?:\/\//i.test(
            link
          )
        ) {
          return;
        }

        const item =
          document.createElement(
            "a"
          );

        item.href = link;
        item.target = "_blank";

        item.rel =
          "noopener noreferrer";

        item.className =
          "px-3 py-1.5 rounded-lg bg-slate-800 text-xs text-cyan-300 hover:text-white border border-cyan-800 flex items-center gap-2 transition";

        item.textContent =
          link;

        socialContainer.appendChild(
          item
        );
      });


      unlockedBanner.classList.remove(
        "hidden"
      );

      downloadBtn.href = "#";

      downloadBtn.onclick =
        async event => {

          event.preventDefault();

          try {

            const response =
              await fetch(
                `${API_BASE}/api/devices/${currentDeviceId}/affidavit-pdf`
              );

            if (!response.ok) {
              throw new Error(
                "Download failed. Check your session and dossier entitlement."
              );
            }

            const url =
              URL.createObjectURL(
                await response.blob()
              );

            const anchor =
              document.createElement(
                "a"
              );

            anchor.href = url;

            anchor.download =
              `SYTECH_DEMO_REPORT_${currentDeviceId}.pdf`;

            anchor.click();

            setTimeout(
              () =>
                URL.revokeObjectURL(
                  url
                ),
              1000
            );

          } catch (error) {

            notify(
              error.message,
              "error"
            );
          }
        };


      const checkout =
        document.getElementById(
          "checkoutSubmitBtn"
        );

      checkout.disabled = true;

      checkout.innerHTML =
        `<i class="fa-solid fa-circle-check text-emerald-400"></i> Dossier Settled & Unlocked`;

      checkout.classList.replace(
        "from-cyan-600",
        "from-slate-700"
      );

      checkout.classList.replace(
        "to-blue-600",
        "to-slate-800"
      );


    /* ========================================================
       NO TELEMETRY
    ======================================================== */

    } else if (
      data.status ===
      "no_telemetry_yet"
    ) {

      badgeEl.innerHTML =
        `<span class="px-3 py-1 rounded-full text-xs font-semibold bg-slate-800 text-slate-300 border border-slate-700 flex items-center gap-1.5">
          <i class="fa-solid fa-clock"></i>
          Awaiting telemetry
        </span>`;

      photoEl.classList.add(
        "blur-md"
      );

      photoOverlay.classList.remove(
        "hidden"
      );

      nameEl.textContent =
        "No evidence captured";

      nameEl.classList.remove(
        "text-emerald-400"
      );

      nameEl.classList.add(
        "text-slate-300"
      );

      phoneEl.textContent = "—";

      carrierEl.textContent = "";

      imsiEl.textContent =
        "No SIM telemetry received";

      bssidEl.textContent =
        "No nearby-network telemetry received";

      socialContainer.innerHTML =
        `<span class="text-xs text-slate-500">
          Evidence fields remain unavailable until a telemetry event arrives.
        </span>`;

      unlockedBanner.classList.add(
        "hidden"
      );

      const checkout =
        document.getElementById(
          "checkoutSubmitBtn"
        );

      checkout.disabled = true;

      checkout.innerHTML =
        `<i class="fa-solid fa-lock text-slate-400"></i> Await telemetry`;

      checkout.classList.replace(
        "from-cyan-600",
        "from-slate-700"
      );

      checkout.classList.replace(
        "to-blue-600",
        "to-slate-800"
      );


    /* ========================================================
       PAYWALL
    ======================================================== */

    } else {

      badgeEl.innerHTML =
        `<span class="px-3 py-1 rounded-full text-xs font-semibold bg-amber-950 text-amber-300 border border-amber-800 flex items-center gap-1.5">
          <i class="fa-solid fa-lock"></i>
          Evidence Obscured (Pending Settlement)
        </span>`;

      photoEl.classList.add(
        "blur-md"
      );

      photoOverlay.classList.remove(
        "hidden"
      );

      nameEl.textContent =
        data.suspect_name_masked ||
        "Th*** M*****";

      nameEl.classList.add(
        "text-amber-400"
      );

      nameEl.classList.remove(
        "text-emerald-400"
      );

      phoneEl.textContent =
        data.phone_number_masked ||
        "+267 71 **** 67";

      carrierEl.textContent =
        `(${data.carrier || "Orange Botswana"})`;

      unlockedBanner.classList.add(
        "hidden"
      );


      if (data.pricing) {

        const optA =
          data.pricing.option_a_dossier;

        const optB =
          data.pricing.option_b_data_recovery;

        document.getElementById(
          "receiptPrice"
        ).textContent =
          `BWP ${data.pricing.verified_purchase_price.toLocaleString(
            "en-US",
            {
              minimumFractionDigits: 2
            }
          )}`;

        document.getElementById(
          "regFeeStatus"
        ).textContent =
          data.pricing.deferred_reg_fee > 0
            ? "P50.00 (Deferred - Pay Once)"
            : "P0.00 (Paid)";

        document.getElementById(
          "optionATotalDisplay"
        ).textContent =
          `BWP ${optA.total_due.toFixed(2)}`;

        document.getElementById(
          "optionABaseFee"
        ).textContent =
          `P${optA.base_fee.toFixed(2)}`;

        document.getElementById(
          "optionADeferredFee"
        ).textContent =
          `P${optA.deferred_reg_fee.toFixed(2)}`;

        document.getElementById(
          "optionBTotalDisplay"
        ).textContent =
          `BWP ${optB.total_due.toFixed(2)}`;

        document.getElementById(
          "optionBDeferredFee"
        ).textContent =
          `P${optB.deferred_reg_fee.toFixed(2)}`;

        updateCheckoutButtonLabel();
      }


      const checkout =
        document.getElementById(
          "checkoutSubmitBtn"
        );

      checkout.disabled = false;

      checkout.classList.replace(
        "from-slate-700",
        "from-cyan-600"
      );

      checkout.classList.replace(
        "to-slate-800",
        "to-blue-600"
      );
    }


    if (openDrawer) {
      caseBody.classList.remove("hidden");
      if (drawerBackdrop) drawerBackdrop.classList.remove("hidden");
    }


  /* ==========================================================
     PREVIEW FALLBACK
  ========================================================== */

  } catch (err) {

    console.error(
      "Failed to load device preview",
      err
    );

    try {

      const detailRes =
        await fetch(
          `${API_BASE}/api/devices/${currentDeviceId}`
        );

      if (detailRes.ok) {

        const detail =
          await detailRes.json();

        if (detail.device) {

          currentDevice = {
            ...currentDevice,
            ...detail.device
          };
        }

        if (detail.user) {

          currentDevice =
            currentDevice || {};

          currentDevice.full_name_omang =
            detail.user.full_name_omang;

          currentDevice.owner_primary_contact =
            detail.user.primary_contact;
        }
      }

    } catch (detailErr) {

      console.warn(
        "Device detail fallback also failed",
        detailErr
      );
    }


    const fallbackDevice =
      currentDevice || {};

    const title =
      [
        fallbackDevice.brand,
        fallbackDevice.model
      ]
        .filter(Boolean)
        .join(" ") ||
      `Device #${currentDeviceId}`;


    document.getElementById(
      "selectedDeviceTitle"
    ).textContent =
      fallbackDevice.hardware_identifier
        ? `${title} (${fallbackDevice.hardware_identifier})`
        : title;


    document.getElementById(
      "selectedDeviceOwner"
    ).textContent =
      fallbackDevice.full_name_omang ||
      "Owner details unavailable";


    const badge =
      document.getElementById(
        "caseStatusBadge"
      );

    badge.className =
      "px-2.5 py-1 text-xs font-bold rounded-md uppercase tracking-wider bg-slate-800 text-slate-300 border border-slate-700 flex items-center gap-1.5";

    badge.textContent =
      formatDeviceStatus(
        fallbackDevice.current_status ||
        "registered"
      );


    document.getElementById(
      "deviceLastPing"
    ).textContent =
      "Registered device loaded; case preview is currently unavailable.";


    caseBody.classList.add(
      "hidden"
    );


    setWorkflow(
      "registered",
      "Registered device loaded. Case preview data could not be loaded."
    );


    renderDeviceRegistry(
      deviceCache
    );


    notify(
      "Device is registered, but its case preview could not be loaded.",
      "error"
    );
  }
}


/* ============================================================
   PRICING
============================================================ */

function selectPricingOption(
  tier
) {
  selectedServiceTier =
    tier;

  const cardA =
    document.getElementById(
      "card-option-a"
    );

  const cardB =
    document.getElementById(
      "card-option-b"
    );

  if (
    tier ===
    "full_intel_dossier"
  ) {

    cardA.classList.add(
      "active-pricing-card",
      "border-cyan-500"
    );

    cardA.classList.remove(
      "border-slate-700"
    );

    cardB.classList.remove(
      "active-pricing-card",
      "border-purple-500"
    );

    cardB.classList.add(
      "border-slate-700"
    );

  } else {

    cardB.classList.add(
      "active-pricing-card",
      "border-purple-500"
    );

    cardB.classList.remove(
      "border-slate-700"
    );

    cardA.classList.remove(
      "active-pricing-card",
      "border-cyan-500"
    );

    cardA.classList.add(
      "border-slate-700"
    );
  }

  updateCheckoutButtonLabel();
}


function updateCheckoutButtonLabel() {
  const button =
    document.getElementById(
      "checkoutSubmitBtn"
    );

  if (
    !currentPreview ||
    currentPreview.status ===
      "no_telemetry_yet"
  ) {
    button.textContent =
      "Await telemetry";

    return;
  }

  if (
    currentPreview.is_settled
  ) {
    button.textContent =
      "Demo dossier settled";

    return;
  }

  const fullDossier =
    selectedServiceTier ===
    "full_intel_dossier";

  const total =
    document.getElementById(
      fullDossier
        ? "optionATotalDisplay"
        : "optionBTotalDisplay"
    ).textContent;

  button.textContent =
    `${fullDossier ? "Unlock demo dossier" : "Simulate recovery fee"} - ${total}`;
}


function selectPaymentMethod(
  method
) {
  selectedPaymentMethod =
    method;

  document
    .querySelectorAll(
      ".pay-method-btn"
    )
    .forEach(
      b =>
        b.classList.remove(
          "active-method"
        )
    );

  if (
    method ===
    "Orange Money"
  ) {
    document
      .getElementById(
        "btn-pay-orange"
      )
      .classList.add(
        "active-method"
      );
  }

  if (
    method ===
    "MyZaka"
  ) {
    document
      .getElementById(
        "btn-pay-myzaka"
      )
      .classList.add(
        "active-method"
      );
  }

  if (
    method ===
    "Smega"
  ) {
    document
      .getElementById(
        "btn-pay-smega"
      )
      .classList.add(
        "active-method"
      );
  }
}


/* ============================================================
   DEMO CONFIRMATION
============================================================ */

function confirmDemoAction(
  message
) {
  const dialog =
    document.getElementById(
      "demoConfirmDialog"
    );

  if (dialog.open) {
    return Promise.resolve(
      false
    );
  }

  document.getElementById(
    "demoConfirmMessage"
  ).textContent =
    message;

  dialog.returnValue =
    "cancel";

  return new Promise(
    resolve => {

      dialog.addEventListener(
        "close",
        () =>
          resolve(
            dialog.returnValue ===
              "confirm"
          ),
        {
          once: true
        }
      );

      dialog.showModal();
    }
  );
}


/* ============================================================
   CHECKOUT
============================================================ */

async function executePaymentCheckout() {
  const submitBtn =
    document.getElementById(
      "checkoutSubmitBtn"
    );

  if (
    submitBtn.disabled ||
    !currentDeviceId
  ) {
    return;
  }

  const checkout = {
    device_id:
      currentDeviceId,

    selected_service:
      selectedServiceTier,

    payment_method:
      selectedPaymentMethod
  };


  if (
    !await confirmDemoAction(
      `Confirm the demo settlement for Device #${currentDeviceId} using ${selectedPaymentMethod}? No money will be transferred.`
    )
  ) {
    return;
  }


  submitBtn.disabled =
    true;

  const storageKey =
    `sytech_checkout_${sessionUser.user_id}_${JSON.stringify(checkout)}`;

  submitBtn.innerHTML =
    `<i class="fa-solid fa-spinner fa-spin"></i> Processing ${selectedPaymentMethod} Payment...`;


  try {

    const retryKey =
      localStorage.getItem(
        storageKey
      ) ||
      crypto.randomUUID();

    localStorage.setItem(
      storageKey,
      retryKey
    );


    const res =
      await fetch(
        `${API_BASE}/api/invoices/checkout`,
        {
          method: "POST",

          headers: {
            "Content-Type":
              "application/json"
          },

          body:
            JSON.stringify({
              ...checkout,
              idempotency_key:
                retryKey
            })
        }
      );


    const result =
      await res.json();


    if (res.ok) {

      notify(
        `Demo settlement complete: ${result.invoice.gateway_reference} • BWP ${result.invoice.total_due.toFixed(2)}`,
        "success"
      );

      loadDevicePreview(
        currentDeviceId
      );

    } else {

      notify(
        `Settlement failed: ${result.detail || "Unknown error"}`,
        "error"
      );
    }

  } catch (err) {

    notify(
      "Could not connect to the checkout service.",
      "error"
    );

  } finally {

    submitBtn.disabled =
      false;
  }
}


/* ============================================================
   HTML ESCAPE
============================================================ */

function escapeHtml(value) {
  const element =
    document.createElement(
      "span"
    );

  element.textContent =
    String(
      value == null
        ? ""
        : value
    );

  return element.innerHTML;
}


/* ============================================================
   OPERATOR TELEMETRY
============================================================ */

function appendTelemetryRow(
  data
) {
  data = {
    ...data,
    device_id:
      Number(
        data.device_id
      )
  };

  for (
    const field of [
      "trigger_type",
      "captured_network_operator",
      "new_sim_number_imsi",
      "captured_ip"
    ]
  ) {
    data[field] =
      escapeHtml(
        data[field]
      );
  }


  data.enrichment =
    Object.fromEntries(
      Object.entries(
        data.enrichment ||
        {}
      ).map(
        ([key, value]) => [
          key,
          escapeHtml(value)
        ]
      )
    );


  const tbody =
    document.getElementById(
      "telemetryLogTable"
    );

  if (!tbody) return;


  const tr =
    document.createElement(
      "tr"
    );

  tr.className =
    "hover:bg-slate-800/60 transition";


  const now =
    data.logged_at
      ? new Date(
          data.logged_at
        ).toLocaleString()
      : new Date()
          .toLocaleTimeString();


  tr.innerHTML = `
    <td class="p-3 font-mono text-slate-400">
      ${escapeHtml(now)}
    </td>

    <td class="p-3 font-bold text-white">
      Device #${data.device_id}
    </td>

    <td class="p-3">
      <span class="px-2 py-0.5 rounded text-[10px] font-bold bg-rose-950 text-rose-400 border border-rose-800">
        ${data.trigger_type || "Unknown"}
      </span>
    </td>

    <td class="p-3 font-mono text-cyan-300">
      ${data.new_sim_number_imsi || "No SIM data"}
    </td>

    <td class="p-3 font-mono text-slate-400">
      ${data.captured_network_operator || "Not captured"}
      <br/>
      ${data.captured_ip || "Not captured"}
    </td>

    <td class="p-3">
      <span class="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-950 text-emerald-400 border border-emerald-800">
        READY
      </span>
    </td>

    <td class="p-3">
      <button
        onclick="selectRegisteredDevice(${data.device_id}); switchTab('paywall');"
        class="px-2 py-1 bg-cyan-700 hover:bg-cyan-600 text-white rounded text-[10px]"
      >
        View Case
      </button>
    </td>
  `;


  tbody.insertBefore(
    tr,
    tbody.firstChild
  );
}


async function loadOperatorCase() {
  const tbody =
    document.getElementById(
      "telemetryLogTable"
    );

  if (
    !tbody ||
    !currentDeviceId
  ) {
    return;
  }


  tbody.innerHTML =
    `<tr>
      <td colspan="7" class="p-6 text-center text-xs text-slate-500">
        <i class="fa-solid fa-spinner fa-spin mr-2"></i>
        Loading selected case history…
      </td>
    </tr>`;


  try {

    const res =
      await fetch(
        `${API_BASE}/api/devices/${currentDeviceId}`
      );


    if (!res.ok) {

      let message =
        "Could not load case history";

      try {
        const errorData =
          await res.json();

        message =
          errorData.detail ||
          message;

      } catch (_) {}

      throw new Error(
        message
      );
    }


    const data =
      await res.json();


    if (data.device) {

      currentDevice = {
        ...currentDevice,
        ...data.device
      };
    }


    if (
      data.user &&
      currentDevice
    ) {

      currentDevice.full_name_omang =
        data.user.full_name_omang;

      currentDevice.owner_primary_contact =
        data.user.primary_contact;
    }


    const intelLogs =
      data.intel_logs ||
      [];


    tbody.innerHTML = "";


    if (
      !intelLogs.length
    ) {

      tbody.innerHTML =
        `<tr>
          <td colspan="7" class="p-6 text-center text-xs text-slate-500">
            No telemetry has been recorded for this device.
          </td>
        </tr>`;

      return;
    }


    intelLogs
      .slice()
      .reverse()
      .forEach(
        log =>
          appendTelemetryRow({
            ...log,

            device_id:
              currentDeviceId,

            enrichment: {
              carrier:
                log.captured_network_operator
            }
          })
      );


  } catch (err) {

    console.error(
      "Failed to load operator case",
      err
    );

    tbody.innerHTML =
      `<tr>
        <td colspan="7" class="p-6 text-center text-xs text-rose-400">
          Case history could not be loaded.
        </td>
      </tr>`;
  }
}


/* ============================================================
   TECHNICIAN HUBS
============================================================ */

async function loadTechnicianHubs() {
  try {

    const res =
      await fetch(
        `${API_BASE}/api/technician-hubs`
      );

    if (!res.ok) {
      throw new Error(
        "Could not load technician hubs"
      );
    }

    const data =
      await res.json();

    const container =
      document.getElementById(
        "technicianHubsList"
      );

    if (!container) return;

    container.innerHTML = "";


    if (
      !data.hubs ||
      data.hubs.length === 0
    ) {

      container.innerHTML = `
        <div class="col-span-2 bg-slate-950 p-6 rounded-xl border border-slate-800 text-center">
          <i class="fa-solid fa-shield-check text-emerald-400 text-2xl mb-2"></i>

          <p class="text-xs text-slate-400">
            No multi-device BSSID clusters currently detected in Gaborone shopping districts.
          </p>
        </div>
      `;

      return;
    }


    data.hubs.forEach(
      hub => {

        const card =
          document.createElement(
            "div"
          );

        card.className =
          "bg-slate-950 border border-rose-900/60 p-4 rounded-xl shadow-lg space-y-3";


        let devicesHtml =
          "";

        (
          hub.compromised_devices ||
          []
        ).forEach(
          d => {

            devicesHtml +=
              `<li class="text-[11px] text-slate-300">
                • <b>Device #${escapeHtml(d.device_id)}</b>:
                ${escapeHtml(d.model)}
                (${escapeHtml(d.imei_or_serial)})
              </li>`;
          }
        );


        card.innerHTML = `
          <div class="flex items-start justify-between">

            <div>

              <span class="px-2 py-0.5 rounded text-[10px] font-bold bg-rose-950 text-rose-400 border border-rose-800 uppercase">
                ${escapeHtml(hub.threat_level)}
              </span>

              <h4 class="text-sm font-bold text-white mt-1.5">
                ${escapeHtml(hub.location_zone)}
              </h4>

              <p class="text-[11px] font-mono text-cyan-400">
                Hardware BSSID:
                ${escapeHtml(hub.bssid)}
              </p>

            </div>

            <span class="text-xs font-bold text-rose-400 bg-rose-950/80 px-2 py-1 rounded border border-rose-800">
              ${escapeHtml(hub.distinct_devices_count)}
              Devices Detected
            </span>

          </div>

          <div class="bg-slate-900/80 p-2.5 rounded-lg border border-slate-800">

            <span class="text-[10px] uppercase font-mono text-slate-400 block mb-1">
              Trapped Hardware Inventory:
            </span>

            <ul class="space-y-1">
              ${devicesHtml}
            </ul>

          </div>

          <p class="text-[10px] text-amber-400 italic">
            <i class="fa-solid fa-bullhorn mr-1"></i>
            ${escapeHtml(hub.recommended_action)}
          </p>
        `;


        container.appendChild(
          card
        );
      }
    );


  } catch (err) {

    console.error(
      "Failed to load technician hubs",
      err
    );
  }
}


/* ============================================================
   DEVICE REGISTRATION
============================================================ */

async function submitNewDeviceWithReceipt() {

  const userId =
    document.getElementById(
      "ocrUserIdSelect"
    ).value ||
    sessionUser.user_id;

  const brand =
    document.getElementById(
      "regBrand"
    ).value.trim();

  const model =
    document.getElementById(
      "regModel"
    ).value.trim();

  const hwId =
    document.getElementById(
      "regHwId"
    ).value.trim();

  const storeName =
    document.getElementById(
      "regStoreName"
    ).value;

  const priceBwp =
    parseFloat(
      document.getElementById(
        "regPriceBwp"
      ).value
    );

  const backupPin =
    document.getElementById(
      "regBackupPin"
    ).value;


  const resultBox =
    document.getElementById(
      "ocrResultBox"
    );


  if (
    !brand ||
    !model ||
    !hwId ||
    !Number.isFinite(priceBwp) ||
    priceBwp <= 0
  ) {

    resultBox.innerHTML =
      `<p class="text-rose-400">
        Complete the brand, model, hardware identifier and purchase price.
      </p>`;

    return;
  }


  if (
    !/^\d{6,12}$/.test(
      backupPin
    )
  ) {

    resultBox.innerHTML =
      `<p class="text-rose-400">
        Backup PIN must contain 6–12 digits.
      </p>`;

    return;
  }


  resultBox.innerHTML =
    `<p class="text-purple-400">
      <i class="fa-solid fa-spinner fa-spin mr-1"></i>
      Registering device; receipt remains unverified...
    </p>`;


  try {

    if (!sessionUser || sessionUser.role !== "customer" || Number(userId) !== Number(sessionUser.user_id)) {
      throw new Error("Sign in to the device owner's customer account to provide owner consent.");
    }
    const consentName = document.getElementById("regConsentName").value.trim();
    const consentAccepted = document.getElementById("regConsentCheck").checked;
    const enrollmentTier = document.getElementById("regEnrollmentTier").value;
    const platform = document.getElementById("regPlatform").value;
    if (!consentAccepted || !consentName) throw new Error("Enter the registered owner's full name and accept the consent agreement.");
    const consentResponse = await fetch(API_BASE + "/api/enrollment/consents", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tier: enrollmentTier, channel: "online_checkout", typed_full_name: consentName, consent_given: true })
    });
    const consentData = await consentResponse.json();
    if (!consentResponse.ok) throw new Error(consentData.detail || "Consent could not be recorded.");

    const res =
      await fetch(
        `${API_BASE}/api/devices/register`,
        {
          method: "POST",

          headers: {
            "Content-Type":
              "application/json"
          },

          body:
            JSON.stringify({
              user_id:
                parseInt(userId),

              consent_id:
                consentData.consent_id,

              platform:
                platform,

              device_type:
                "smartphone",

              brand:
                brand,

              model:
                model,

              hardware_identifier:
                hwId,

              purchase_price_bwp:
                priceBwp,

              store_name:
                storeName,

              master_backup_pin:
                backupPin
            })
        }
      );


    const data =
      await res.json();


    if (res.ok) {

      currentDeviceId =
        data.device_id;

      const ocr =
        data.ocr_verification ||
        {};

      const fee =
        Number(
          ocr.calculated_success_fee_bwp ||
          0
        );


      resultBox.textContent =
        `Device #${data.device_id} registered with recorded owner consent. Enrollment is pending device setup; protection is not active until verified. Estimated fee: P${fee.toFixed(2)}.`;


      await loadInitialData();

      switchTab(
        "paywall"
      );


    } else {

      resultBox.textContent =
        "Registration failed: " +
        (
          typeof data.detail ===
          "string"
            ? data.detail
            : JSON.stringify(
                data.detail
              )
        );
    }


  } catch (err) {

    console.error(
      "Device registration failed",
      err
    );

    resultBox.innerHTML =
      `<p class="text-rose-400">
        Network error during device registration.
      </p>`;
  }
}


/* ============================================================
   MASTER BACKUP PIN
============================================================ */

function openMasterPinModal() {

  if (!currentDeviceId) {

    notify(
      "Select a device first.",
      "error"
    );

    return;
  }

  document
    .getElementById(
      "masterPinModal"
    )
    .classList.remove(
      "hidden"
    );

  document.getElementById(
    "masterPinInput"
  ).value = "";

  document.getElementById(
    "masterPinInput"
  ).focus();
}


function closeMasterPinModal() {

  document
    .getElementById(
      "masterPinModal"
    )
    .classList.add(
      "hidden"
    );
}


async function submitMasterPin() {

  const pin =
    document.getElementById(
      "masterPinInput"
    ).value;


  try {

    const res =
      await fetch(
        `${API_BASE}/api/devices/${currentDeviceId}/verify-master-pin`,
        {
          method: "POST",

          headers: {
            "Content-Type":
              "application/json"
          },

          body:
            JSON.stringify({
              device_id:
                currentDeviceId,

              entered_pin:
                pin
            })
        }
      );


    const data =
      await res.json();


    if (res.ok) {

      notify(
        "Reset successful: device secured.",
        "success"
      );

      closeMasterPinModal();

      loadDevicePreview(
        currentDeviceId
      );

      resetPhoneSimulator();
      resetLaptopSimulator();

    } else {

      notify(
        "Access denied: " +
        (
          data.detail ||
          "Incorrect PIN"
        ),
        "error"
      );
    }


  } catch (err) {

    notify(
      "Connection error verifying PIN.",
      "error"
    );
  }
}


/* ============================================================
   REMOTE TOKEN
============================================================ */

async function generateRemoteTokenForCurrentDevice() {

  if (!currentDeviceId) {

    notify(
      "Select a device first.",
      "error"
    );

    return;
  }


  const verified =
    document.getElementById(
      "operatorIdentityVerified"
    );


  if (
    !verified ||
    !verified.checked
  ) {

    notify(
      "Confirm caller verification before generating a reset token.",
      "error"
    );

    return;
  }


  if (
    !await confirmDemoAction(
      `Generate a single-use reset token for Device #${currentDeviceId}?`
    )
  ) {
    return;
  }


  try {

    const res =
      await fetch(
        `${API_BASE}/api/devices/${currentDeviceId}/generate-remote-token`,
        {
          method: "POST"
        }
      );


    const data =
      await res.json();


    if (res.ok) {

      document.getElementById(
        "remoteTokenDisplay"
      ).value =
        data.remote_token;

      notify(
        `Single-use reset token generated for Device #${currentDeviceId}.`,
        "success"
      );

    } else {

      notify(
        data.detail ||
        "Could not generate reset token.",
        "error"
      );
    }


  } catch (err) {

    notify(
      "Could not generate a reset token.",
      "error"
    );
  }
}


/* ============================================================
   SAMPLE DEMO TELEMETRY
============================================================ */

async function triggerSampleStolenEvent() {

  if (!currentDeviceId) {

    notify(
      "Select a device first.",
      "error"
    );

    return;
  }


  try {

    const response =
      await fetch(
        `${API_BASE}/api/telemetry/ingress`,
        {
          method: "POST",

          headers: {
            "Content-Type":
              "application/json"
          },

          body:
            JSON.stringify({
              device_id:
                currentDeviceId,

              trigger_type:
                "sim_swap",

              local_failed_attempts:
                3,

              new_sim_number_imsi:
                "652028912384910",

              new_phone_number:
                "+26771234567",

              captured_network_operator:
                "Orange Botswana",

              nearby_wifi_macs:
                "A4:2B:B0:19:C2:5E,88:DE:A9:31:8B:20"
            })
        }
      );


    if (!response.ok) {

      let message =
        "Demo telemetry is unavailable.";

      try {

        const data =
          await response.json();

        message =
          data.detail ||
          message;

      } catch (_) {}

      notify(
        message,
        "error"
      );

      return;
    }


    notify(
      "Demo telemetry event submitted.",
      "success"
    );


  } catch (err) {

    console.error(err);

    notify(
      "Could not submit demo telemetry.",
      "error"
    );
  }
}


/* ============================================================
   TRAPPHON SIMULATOR
============================================================ */

function simulatePhoneUnlockAttempt() {

  if (!currentDeviceId) {

    notify(
      "Select a device first.",
      "error"
    );

    return;
  }


  phoneFailedAttempts++;


  document.getElementById(
    "phoneFailedAttemptsText"
  ).textContent =
    `Failed attempts: ${phoneFailedAttempts} / 3`;


  if (
    phoneFailedAttempts >= 3
  ) {

    document
      .getElementById(
        "phoneNormalState"
      )
      .classList.add(
        "hidden"
      );

    document
      .getElementById(
        "phoneHoneypotState"
      )
      .classList.remove(
        "hidden"
      );


    fetch(
      `${API_BASE}/api/telemetry/ingress`,
      {
        method: "POST",

        headers: {
          "Content-Type":
            "application/json"
        },

        body:
          JSON.stringify({
            device_id:
              currentDeviceId,

            trigger_type:
              "failed_login",

            local_failed_attempts:
              phoneFailedAttempts
          })
      }
    ).catch(
      err =>
        console.error(
          err
        )
    );
  }
}


function simulateSimInsertion() {

  if (!currentDeviceId) {

    notify(
      "Select a device first.",
      "error"
    );

    return;
  }


  alert(
    "Demo SIM insertion event.\nA simulated telemetry event will be sent to the SYTECH backend."
  );


  fetch(
    `${API_BASE}/api/telemetry/ingress`,
    {
      method: "POST",

      headers: {
        "Content-Type":
          "application/json"
      },

      body:
        JSON.stringify({
          device_id:
            currentDeviceId,

          trigger_type:
            "sim_swap",

          new_sim_number_imsi:
            "652028912384910",

          new_phone_number:
            "+26771234567",

          captured_network_operator:
            "Orange Botswana"
        })
    }
  ).catch(
    err =>
      console.error(
        err
      )
  );
}


function resetPhoneSimulator() {

  phoneFailedAttempts = 0;

  const normal =
    document.getElementById(
      "phoneNormalState"
    );

  const honeypot =
    document.getElementById(
      "phoneHoneypotState"
    );

  const attempts =
    document.getElementById(
      "phoneFailedAttemptsText"
    );

  const input =
    document.getElementById(
      "simPhonePinInput"
    );


  if (normal) {
    normal.classList.remove(
      "hidden"
    );
  }

  if (honeypot) {
    honeypot.classList.add(
      "hidden"
    );
  }

  if (attempts) {
    attempts.textContent =
      "Failed attempts: 0 / 3";
  }

  if (input) {
    input.value = "";
  }
}


/* ============================================================
   TRAPLAP SIMULATOR
============================================================ */

function simulateLaptopUnlockAttempt() {

  laptopFailedAttempts++;


  document.getElementById(
    "laptopAttemptsText"
  ).textContent =
    `Failed logins: ${laptopFailedAttempts} / 3`;


  if (
    laptopFailedAttempts >= 3
  ) {

    document
      .getElementById(
        "laptopNormalState"
      )
      .classList.add(
        "hidden"
      );

    document
      .getElementById(
        "laptopCaptiveState"
      )
      .classList.remove(
        "hidden"
      );
  }
}


function triggerLaptopBiosAttempt() {

  alert(
    "Demo boot-attempt event detected.\nThe simulator will display the captive lockout state."
  );

  document
    .getElementById(
      "laptopNormalState"
    )
    .classList.add(
      "hidden"
    );

  document
    .getElementById(
      "laptopCaptiveState"
    )
    .classList.remove(
      "hidden"
    );
}


function triggerLaptopWebcamFlash() {

  const led =
    document.getElementById(
      "laptopWebcamLed"
    );

  if (!led) return;


  led.classList.replace(
    "bg-cyan-400",
    "bg-rose-500"
  );


  setTimeout(
    () => {

      led.classList.replace(
        "bg-rose-500",
        "bg-cyan-400"
      );

      alert(
        "Demo camera indicator activated. No real image capture occurs in this browser simulation."
      );

    },
    300
  );
}


function simulateLaptopWifiConnect() {

  if (!currentDeviceId) {

    notify(
      "Select a device first.",
      "error"
    );

    return;
  }


  alert(
    "Demo Wi-Fi connection event.\nSimulated network telemetry will be sent to the SYTECH backend."
  );


  fetch(
    `${API_BASE}/api/telemetry/ingress`,
    {
      method: "POST",

      headers: {
        "Content-Type":
          "application/json"
      },

      body:
        JSON.stringify({
          device_id:
            currentDeviceId,

          trigger_type:
            "wifi_captive_connect",

          nearby_wifi_macs:
            "A4:2B:B0:19:C2:5E,B2:11:C4:58:AA:12",

          captured_ip:
            "168.167.12.84",

          captured_network_operator:
            "Botswana Telecom (BTC Fiber)"
        })
    }
  ).catch(
    err =>
      console.error(
        err
      )
  );
}


function resetLaptopSimulator() {

  laptopFailedAttempts = 0;


  const normal =
    document.getElementById(
      "laptopNormalState"
    );

  const captive =
    document.getElementById(
      "laptopCaptiveState"
    );

  const attempts =
    document.getElementById(
      "laptopAttemptsText"
    );

  const input =
    document.getElementById(
      "laptopPassInput"
    );


  if (normal) {
    normal.classList.remove(
      "hidden"
    );
  }

  if (captive) {
    captive.classList.add(
      "hidden"
    );
  }

  if (attempts) {
    attempts.textContent =
      "Failed logins: 0 / 3";
  }

  if (input) {
    input.value = "";
  }
}


/* ============================================================
   CHANGE BACKUP PIN
============================================================ */

async function changeBackupPin(
  event
) {

  event.preventDefault();


  if (!currentDeviceId) {

    return notify(
      "Select a device first.",
      "error"
    );
  }


  const form =
    event.target;

  const button =
    form.querySelector(
      "button"
    );

  button.disabled =
    true;


  try {

    const response =
      await fetch(
        `${API_BASE}/api/devices/${currentDeviceId}/backup-pin`,
        {
          method: "PUT",

          headers: {
            "Content-Type":
              "application/json"
          },

          body:
            JSON.stringify({
              password:
                document.getElementById(
                  "pinAccountPassword"
                ).value,

              new_pin:
                document.getElementById(
                  "replacementPin"
                ).value
            })
        }
      );


    const data =
      await response.json();


    if (!response.ok) {

      throw new Error(
        typeof data.detail ===
        "string"
          ? data.detail
          : "Please check the password and PIN."
      );
    }


    form.reset();


    notify(
      "Backup PIN saved. Use it above to reset the demo device.",
      "success"
    );


  } catch (error) {

    notify(
      error.message,
      "error"
    );

  } finally {

    button.disabled =
      false;
  }
}

/* PARTNER AGENT WORKSPACE */
let activePartnerIntakeId = null;

async function submitPartnerProfile(event) {
  event.preventDefault();
  const response = await fetch(API_BASE + "/api/partner/profile", {
    method: "POST", headers: {"Content-Type":"application/json"},
    body: JSON.stringify({
      cafe_name: document.getElementById("partnerCafeName").value.trim(),
      town_village: document.getElementById("partnerTown").value.trim()
    })
  });
  const data = await response.json();
  document.getElementById("partnerIntakeMessage").textContent = response.ok
    ? "Partner profile submitted. It must be approved before you can submit enrollments."
    : (data.detail || "Could not submit partner profile.");
}

async function submitPartnerIntake(event) {
  event.preventDefault();
  const payload = {
    owner_user_id: Number(document.getElementById("partnerOwnerId").value),
    owner_contact: document.getElementById("partnerOwnerContact").value.trim(),
    platform: document.getElementById("partnerPlatform").value,
    device_type: document.getElementById("partnerDeviceType").value,
    brand: document.getElementById("partnerBrand").value.trim(),
    model: document.getElementById("partnerModel").value.trim(),
    hardware_identifier: document.getElementById("partnerHardwareId").value.trim(),
    purchase_price_bwp: Number(document.getElementById("partnerPrice").value)
  };
  const response = await fetch(API_BASE + "/api/partner/intakes", {
    method: "POST", headers: {"Content-Type":"application/json"}, body: JSON.stringify(payload)
  });
  const data = await response.json();
  const message = document.getElementById("partnerIntakeMessage");
  if (!response.ok) { message.textContent = data.detail || "Could not create intake."; return; }
  activePartnerIntakeId = data.intake_id;
  document.getElementById("partnerOtpForm").classList.remove("hidden");
  message.textContent = data.qa_test_mode && data.qa_test_otp
    ? "[QA TEST MODE] Verification Code: " + data.qa_test_otp
    : "Owner verification code sent via " + data.delivery_provider + ".";
  loadPartnerPortal();
}

async function verifyPartnerOwner(event) {
  event.preventDefault();
  if (!activePartnerIntakeId) return;
  const response = await fetch(API_BASE + "/api/partner/intakes/" + activePartnerIntakeId + "/verify-owner", {
    method: "POST", headers: {"Content-Type":"application/json"},
    body: JSON.stringify({otp: document.getElementById("partnerOtp").value.trim()})
  });
  const data = await response.json();
  document.getElementById("partnerIntakeMessage").textContent = response.ok
    ? "Owner verified. Enrollment record created; protection remains NOT VERIFIED until platform setup is confirmed."
    : (data.detail || "Owner verification failed.");
  if (response.ok) {
    activePartnerIntakeId = null;
    document.getElementById("partnerOtpForm").classList.add("hidden");
    document.getElementById("partnerOtp").value = "";
    loadPartnerPortal();
  }
}

async function loadPartnerPortal() {
  const target = document.getElementById("partnerPortalContent");
  if (!target) return;
  const response = await fetch(API_BASE + "/api/partner/portal");
  const data = await response.json();
  if (!response.ok) { target.textContent = data.detail || "Partner portal unavailable."; return; }
  const section = (title, rows, fields) => {
    const wrap = document.createElement("section");
    const heading = document.createElement("h4"); heading.className = "mb-2 font-semibold text-white"; heading.textContent = title; wrap.append(heading);
    if (!rows.length) { const empty = document.createElement("p"); empty.className = "text-xs text-slate-500"; empty.textContent = "No records yet."; wrap.append(empty); }
    rows.forEach(row => { const item = document.createElement("div"); item.className = "mb-2 rounded-lg border border-slate-800 bg-slate-950 p-3 text-xs";
      item.textContent = fields.map(key => key.replaceAll("_"," ") + ": " + (row[key] ?? "—")).join(" · "); wrap.append(item); });
    return wrap;
  };
  target.replaceChildren(
    section("Intakes", data.intakes, ["intake_id","owner_user_id","intake_status","created_at"]),
    section("Verified enrollments", data.enrollments, ["device_id","enrollment_status","protection_status","created_at"]),
    section("Commission ledger", data.commissions, ["commission_id","amount_bwp","status","payment_reference"])
  );
}

async function loadAdminPartners() {
  const target = document.getElementById("adminPartnerContent");
  if (!target || !sessionUser || sessionUser.role !== "admin") return;
  const response = await fetch(API_BASE + "/api/admin/partners");
  const rows = await response.json();
  if (!response.ok) { target.textContent = rows.detail || "Could not load partners."; return; }
  target.replaceChildren();
  if (!rows.length) { target.textContent = "No partner profiles submitted."; return; }
  rows.forEach(partner => {
    const card = document.createElement("div"); card.className = "rounded-lg border border-slate-800 bg-slate-950 p-3";
    const title = document.createElement("p"); title.className = "font-semibold text-white";
    title.textContent = partner.cafe_name + " · " + partner.town_village + " · " + partner.approval_status;
    card.append(title);
    if (partner.approval_status === "PENDING") {
      const approve = document.createElement("button"); approve.className = "mt-3 rounded-lg bg-emerald-800 px-3 py-2 text-xs font-bold";
      approve.textContent = "Approve partner";
      approve.onclick = async () => {
        const result = await fetch(API_BASE + "/api/admin/partners/" + partner.agent_user_id + "/approve", {method:"POST"});
        if (result.ok) loadAdminPartners(); else notify("Partner approval failed.","error");
      };
      card.append(approve);
    }
    target.append(card);
  });
  const commissionResponse = await fetch(API_BASE + "/api/admin/commissions");
  const commissions = await commissionResponse.json();
  const ledger = document.createElement("section");
  ledger.className = "mt-6";
  const heading = document.createElement("h3");
  heading.className = "mb-3 font-bold text-white";
  heading.textContent = "Commission payments";
  ledger.append(heading);
  if (!commissionResponse.ok || !commissions.length) {
    const empty = document.createElement("p");
    empty.className = "text-xs text-slate-500";
    empty.textContent = commissionResponse.ok ? "No commission records yet." : "Could not load commissions.";
    ledger.append(empty);
  } else {
    commissions.forEach(commission => {
      const row = document.createElement("div");
      row.className = "mb-2 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-800 bg-slate-950 p-3";
      const summary = document.createElement("span");
      summary.className = "text-xs";
      summary.textContent = commission.cafe_name + " · P" + Number(commission.amount_bwp).toFixed(2) + " · " + commission.status;
      row.append(summary);
      if (commission.status === "PENDING") {
        const pay = document.createElement("button");
        pay.className = "rounded-lg bg-emerald-800 px-3 py-2 text-xs font-bold";
        pay.textContent = "Mark paid";
        pay.onclick = async () => {
          const reference = window.prompt("Enter payment reference:");
          if (!reference || !reference.trim()) return;
          const result = await fetch(API_BASE + "/api/admin/commissions/" + commission.commission_id + "/pay?payment_reference=" + encodeURIComponent(reference.trim()), {method:"POST"});
          if (result.ok) loadAdminPartners(); else notify("Commission payment update failed.","error");
        };
        row.append(pay);
      }
      ledger.append(row);
    });
  }
  target.append(ledger);
}


async function downloadCaseForensicPdf(caseId) {
  const response = await fetch(API_BASE + "/api/recovery-cases/" + caseId + "/forensic-report.pdf");
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    notify(error.detail || "Could not generate forensic snapshot.", "error");
    return;
  }
  const blob = await response.blob();
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = "SYTECH_CASE_" + caseId + "_FORENSIC_SNAPSHOT.pdf";
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(objectUrl);
}
