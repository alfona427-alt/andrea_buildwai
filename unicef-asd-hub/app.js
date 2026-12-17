import { supabase } from "./config.js";
import { initAiCoach } from "./ai-coach.js";

let currentUser = null;
let currentProfile = null;
let currentBadges = [];
let authMode = "signin";
let allIdeas = [];
let renderedIdeas = [];
let pendingIdeas = [];
let activeCommitteeFilter = "all";
let searchTerm = "";
let allBadges = [];
let reportTarget = null;
let confirmCallback = null;

// ---- auth dedupe state ----
let authInitDone = false;
let lastHandledUserId = null;
let domReady = false;
let searchDebounceTimer = null;

const COMMITTEES = ["events", "fundraising", "media", "awareness"];
const isMod = () => Boolean(currentProfile && (currentProfile.role === "president" || currentProfile.role === "moderator"));
const isPresident = () => Boolean(currentProfile && currentProfile.role === "president");

document.addEventListener("DOMContentLoaded", () => {
  domReady = true;
  setupEventListeners();
  initializeAuth();
});

const lockedForms = new Set();

function setupEventListeners() {
  initAiCoach(supabase, {
    fields: { title: "#prop-title", committee: "#prop-committee", description: "#prop-description" },
    openProposal: () => window.openProposalModal(),
  });
  // Back button: never show a cached page from a previous user.
  window.addEventListener("pageshow", (ev) => { if (ev.persisted) location.reload(); });
  // Friendly message when the internet drops.
  const banner = document.createElement("div");
  banner.className = "hidden fixed bottom-4 inset-x-4 z-[100] bg-amber-500 text-white text-sm font-bold text-center rounded-lg p-3";
  banner.textContent = "You're offline. Check your internet connection, then try again.";
  document.body.appendChild(banner);
  window.addEventListener("offline", () => banner.classList.remove("hidden"));
  window.addEventListener("online", () => banner.classList.add("hidden"));
  document.getElementById("auth-form")?.addEventListener("submit", handleAuthSubmit);
  document.getElementById("logout-btn")?.addEventListener("click", handleSignOut);
  document.getElementById("submit-idea-btn")?.addEventListener("click", handleSubmitIdea);
  document.getElementById("github-signin-btn")?.addEventListener("click", handleGitHubSignIn);
  document.getElementById("change-pw-form")?.addEventListener("submit", handleChangePassword);
  document.getElementById("username-form")?.addEventListener("submit", handleUsernameSubmit);
  document.getElementById("event-form")?.addEventListener("submit", handleEventSubmit);
}

async function initializeAuth() {
  // 1) Initial getSession — resolves the stored session (if any)
  const { data: { session } } = await supabase.auth.getSession();
  lastHandledUserId = session?.user?.id || null;
  await updateAuthState(session?.user || null);
  authInitDone = true;

  // 2) Listener for subsequent auth events, deduped
  supabase.auth.onAuthStateChange((event, s) => {
    // Supabase fires INITIAL_SESSION right after getSession() — skip it, we already handled it
    if (event === "INITIAL_SESSION") return;

    // Token refresh doesn't need a full reload if it's the same user — profile/feed are already loaded
    if (event === "TOKEN_REFRESHED" && s?.user?.id === lastHandledUserId) {
      lastHandledUserId = s?.user?.id || null;
      return;
    }

    // Skip duplicate SIGNED_IN for the same user (can fire on tab focus in some setups)
    if (event === "SIGNED_IN" && s?.user?.id === lastHandledUserId) {
      return;
    }

    lastHandledUserId = s?.user?.id || null;
    // Supabase can freeze if other Supabase calls are awaited inside this listener, so run them just after.
    setTimeout(() => updateAuthState(s?.user || null), 0);
  });
}

async function updateAuthState(user) {
  if (!domReady) return; // guard against DOM race on hard refresh
  currentUser = user;

  const portalView = document.getElementById("portal-view");
  const websiteView = document.getElementById("website-view");
  const subnav = document.getElementById("app-subnav");
  const navOut = document.getElementById("nav-logged-out");
  const navIn = document.getElementById("nav-logged-in");
  const modTabBtn = document.getElementById("tab-btn-moderation");
  const modSection = document.getElementById("sec-moderation");

  if (currentUser) {
    await fetchOrCreateUserProfile(currentUser);

    portalView?.classList.add("hidden");
    websiteView?.classList.remove("hidden");
    subnav?.classList.remove("hidden");
    navOut?.classList.add("hidden");
    navIn?.classList.remove("hidden");

    // Mod panel visibility — inline style ONLY (no class/style conflict)
    if (isMod()) {
      if (modTabBtn) {
        modTabBtn.classList.remove("hidden");
        modTabBtn.style.display = "inline-flex";
      }
      // NOTE: sec-moderation visibility is controlled by switchTab()
    } else {
      if (modTabBtn) {
        modTabBtn.classList.add("hidden");
        modTabBtn.style.display = "none";
      }
      if (modSection) {
        modSection.classList.add("hidden");
        modSection.style.display = "none";
      }
      switchTab("feed");
    }

    // Parallel loads — one failure never blocks the rest
    const results = await Promise.allSettled([
      loadIdeasFeed(),
      loadEvents(),
      loadSpotlight(),
      loadAllBadges(),
      loadUserBadges(),
    ]);
    results.forEach((r, i) => {
      if (r.status === "rejected") {
        console.error(`[updateAuthState] load #${i} failed:`, r.reason);
      }
    });

    // Mod panel load is fire-and-forget; don't block dashboard render
    if (isMod()) {
      loadModPanel().catch(err => console.error("[updateAuthState] loadModPanel failed:", err));
    }
  } else {
    currentProfile = null;
    if (modTabBtn) {
      modTabBtn.classList.add("hidden");
      modTabBtn.style.display = "none";
    }
    if (modSection) {
      modSection.classList.add("hidden");
      modSection.style.display = "none";
    }
    portalView?.classList.remove("hidden");
    websiteView?.classList.add("hidden");
    subnav?.classList.add("hidden");
    navOut?.classList.remove("hidden");
    navIn?.classList.add("hidden");
  }
}

async function fetchOrCreateUserProfile(user) {
  const { data, error } = await supabase
    .from("profiles")
    .select("*")
    .eq("id", user.id)
    .maybeSingle();

  if (error) {
    // Most common cause: RLS policy missing or token not yet refreshed.
    console.error("[fetchOrCreateUserProfile] profiles select error (check RLS):", error);
    // Don't blindly upsert — leave profile null-ish so UI shows fallback safely
  }

  let profile = data;

  // Fallback username from signup metadata, GitHub username, or email prefix
  const fallbackUsername = (
    user.user_metadata?.username ||
    user.user_metadata?.user_name ||
    (user.email ? user.email.split("@")[0].replace(/[^a-zA-Z0-9_]/g, "_") : "")
  ).slice(0, 20);

  const fallbackFullname = user.user_metadata?.full_name || fallbackUsername;

  if (!profile || !profile.username) {
    if (fallbackUsername) {
      const { data: upserted, error: upErr } = await supabase
        .from("profiles")
        .upsert({
          id: user.id,
          username: fallbackUsername,
          full_name: fallbackFullname,
          auth_provider: user.app_metadata?.provider || "email",
        })
        .select("*")
        .maybeSingle();
      if (upErr) {
        console.error("[fetchOrCreateUserProfile] profiles upsert error (check RLS):", upErr);
      }
      if (upserted) profile = upserted;
    }
  }

  const { data: roleRow } = await supabase.from("user_roles").select("role").eq("user_id", user.id).maybeSingle();
  currentProfile = { ...(profile || { id: user.id, username: fallbackUsername }), role: roleRow?.role || "member" };

  // ---- FIX: only hide the onboarding modal when a real username exists ----
  const usernameModal = document.getElementById("username-modal");
  const hasUsername = Boolean(currentProfile?.username && currentProfile.username.length > 0);
  if (usernameModal) {
    if (hasUsername) {
      usernameModal.classList.add("hidden");
    } else {
      usernameModal.classList.remove("hidden");
    }
  }

  const displayHandle = currentProfile?.username ? `@${currentProfile.username}` : "—";
  const nav = document.getElementById("nav-username");
  if (nav) nav.innerText = displayHandle;

  const accUser = document.getElementById("acc-username-display");
  const accEmail = document.getElementById("acc-email-display");
  const accRole = document.getElementById("acc-role-display");
  if (accUser) accUser.innerText = displayHandle;
  if (accEmail) accEmail.innerText = user.email || "—";
  if (accRole) accRole.innerText = currentProfile?.role || "member";
}

async function loadUserBadges() {
  if (!currentUser) return;
  const { data, error } = await supabase
    .from("user_badges")
    .select("badges(name,icon)")
    .eq("user_id", currentUser.id);
  if (error) {
    console.error("[loadUserBadges] error:", error);
    return;
  }
  currentBadges = (data || []).map(r => r.badges).filter(Boolean);
  const el = document.getElementById("acc-badges-display");
  if (el) el.innerHTML = currentBadges.length ? currentBadges.map(b => `${escapeHtml(b.icon)} ${escapeHtml(b.name)}`).join("<br>") : "—";
}

async function loadAllBadges() {
  const { data, error } = await supabase.from("badges").select("*").order("name");
  if (error) {
    console.error("[loadAllBadges] error:", error);
    return;
  }
  allBadges = data || [];
  const sel = document.getElementById("badge-select");
  if (sel) sel.innerHTML = allBadges.map(b => `<option value="${escapeHtml(b.id)}">${escapeHtml(b.icon)} ${escapeHtml(b.name)}</option>`).join("");
}

async function handleGitHubSignIn() {
  const { error } = await supabase.auth.signInWithOAuth({
    provider: "github",
    options: { redirectTo: window.location.href },
  });
  if (error) alert("GitHub Sign-In Error: " + error.message);
}

window.toggleAuthTab = function (mode) {
  authMode = mode;
  document.getElementById("signup-fields-group").classList.toggle("hidden", mode !== "signup");
  document.getElementById("auth-submit-btn").innerHTML = mode === "signin" ? "<span>Sign In</span>" : "<span>Create Account</span>";
  document.getElementById("auth-tab-signin").className = mode === "signin" ? "pb-3 px-4 font-bold text-sm text-[#00ADEF] border-b-2 border-[#00ADEF]" : "pb-3 px-4 font-bold text-sm text-slate-400 border-b-2 border-transparent";
  document.getElementById("auth-tab-signup").className = mode === "signup" ? "pb-3 px-4 font-bold text-sm text-[#00ADEF] border-b-2 border-[#00ADEF]" : "pb-3 px-4 font-bold text-sm text-slate-400 border-b-2 border-transparent";
};

window.showAuthPortal = () => {
  document.getElementById("portal-view").classList.remove("hidden");
  document.getElementById("website-view").classList.add("hidden");
  window.scrollTo({ top: 0, behavior: "smooth" });
};

async function handleAuthSubmit(e) {
  e.preventDefault();
  const email = document.getElementById("auth-email").value.trim();
  const password = document.getElementById("auth-password").value.trim();

  if (authMode === "signup") {
    const username = document.getElementById("auth-username").value.trim().replace(/^@/, "");
    const fullname = document.getElementById("auth-fullname").value.trim();
    if (!/^[a-zA-Z0-9_]{3,20}$/.test(username)) return alert("Username must be 3-20 chars (letters/numbers/_).");
    if (!isStrongPassword(password)) return alert("Password must be 8+ chars with lowercase, uppercase, and a number.");

    const { data: free } = await supabase.rpc("username_available", { name: username });
    if (free === false) return alert("Username already taken.");

    const { data, error } = await supabase.auth.signUp({
      email,
      password,
      options: { data: { username, full_name: fullname } },
    });
    if (error) return alert("Sign Up Error: " + error.message);
    if (data.user && data.user.identities && data.user.identities.length === 0) return alert("That email already has an account. Try signing in.");

    if (data.user) {
      if (data.session) {
        await supabase.from("profiles").upsert({
          id: data.user.id,
          username,
          full_name: fullname,
          auth_provider: "email",
        });
        await fetchOrCreateUserProfile(data.user);
      } else {
        alert("Check your email to confirm, then sign in.");
      }
    }
  } else {
    const { error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) alert("Sign In Error: " + error.message);
  }
}

function isStrongPassword(pw) {
  return pw.length >= 8 && /[a-z]/.test(pw) && /[A-Z]/.test(pw) && /[0-9]/.test(pw);
}

async function handleSignOut() {
  await supabase.auth.signOut();
  location.reload();
}

async function handleUsernameSubmit(e) {
  e.preventDefault();
  if (!currentUser) return;

  let username = document.getElementById("onboard-username").value.trim();
  if (username.startsWith("@")) {
    username = username.substring(1);
  }

  const fullname = document.getElementById("onboard-fullname").value.trim();
  if (!/^[a-zA-Z0-9_]{3,20}$/.test(username)) return alert("Username must be 3-20 chars (letters/numbers/_).");

  const { data: existing } = await supabase.from("profiles").select("id").eq("username", username).maybeSingle();
  if (existing && existing.id !== currentUser.id) return alert("Username already taken.");

  const provider = currentUser.app_metadata?.provider || "email";
  const { error } = await supabase.from("profiles").upsert({
    id: currentUser.id,
    username,
    full_name: fullname,
    auth_provider: provider,
  });
  if (error) return alert("Error: " + error.message);

  document.getElementById("username-modal")?.classList.add("hidden");
  await fetchOrCreateUserProfile(currentUser);
}

async function handleChangePassword(e) {
  e.preventDefault();
  const pw = document.getElementById("new-password").value.trim();
  const confirm = document.getElementById("confirm-password").value.trim();
  if (pw !== confirm) return alert("Passwords do not match.");
  if (!isStrongPassword(pw)) return alert("Password must be 8+ chars with lowercase, uppercase, and a number.");
  const { error } = await supabase.auth.updateUser({ password: pw });
  if (error) return alert("Error: " + error.message);
  alert("Password updated!");
  e.target.reset();
}

async function handleSubmitIdea(e) {
  e?.preventDefault?.();
  if (lockedForms.has("handleSubmitIdea")) return;
  lockedForms.add("handleSubmitIdea");
  try { await handleSubmitIdeaInner(e); } finally { lockedForms.delete("handleSubmitIdea"); }
}

async function handleSubmitIdeaInner(e) {
  if (!currentUser) return alert("Please sign in.");
  const title = document.getElementById("prop-title").value.trim();
  const committee = document.getElementById("prop-committee").value;
  const description = document.getElementById("prop-description").value.trim();
  const fileInput = document.getElementById("prop-file");
  const file = fileInput?.files[0];

  if (!title || !description) return alert("Fill title & description.");
  if (title.length > 120 || description.length > 4000) return alert("Title max 120 characters, description max 4000.");
  if (!COMMITTEES.includes(committee)) return alert("Invalid committee.");

  let attachmentPath = null;
  if (file) {
    const MAX = 5 * 1024 * 1024;
    const ALLOWED = ["image/jpeg", "image/png", "image/gif", "image/webp", "application/pdf", "text/plain"];
    if (file.size > MAX) return alert("Max 5MB.");
    if (!ALLOWED.includes(file.type)) return alert("Allowed: image, PDF, txt.");
    const ext = { "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp", "application/pdf": "pdf", "text/plain": "txt" }[file.type];
    const path = `${currentUser.id}/${Date.now()}.${ext}`;
    const { error: upErr } = await supabase.storage.from("idea-attachments").upload(path, file);
    if (upErr) return alert("Upload error: " + upErr.message);
    attachmentPath = path;
  }

  const { error } = await supabase.from("ideas").insert([{
    user_id: currentUser.id,
    title,
    committee,
    description,
    attachment_url: attachmentPath,
    status: "pending",
  }]);

  if (error) {
    // FIX: clean up orphaned upload if insert failed
    if (attachmentPath) {
      await supabase.storage.from("idea-attachments").remove([attachmentPath]);
    }
    return alert("Error: " + error.message);
  }

  alert("Submitted for executive review!");
  document.getElementById("prop-title").value = "";
  document.getElementById("prop-description").value = "";
  if (fileInput) fileInput.value = "";
  closeProposalModal();
  await loadIdeasFeed();
  if (isMod()) await loadModPanel();
}

async function loadIdeasFeed() {
  const feedEl = document.getElementById("ideas-feed-container");
  if (!feedEl) return;

  const { data, error } = await supabase
    .from("ideas")
    .select("*, profiles!ideas_user_id_fkey(username)")
    .order("created_at", { ascending: false });

  if (error) {
    console.error("[loadIdeasFeed] error (check FK name + RLS):", error);
    feedEl.innerHTML = `<p class="text-red-500 font-semibold col-span-full">Error: ${escapeHtml(error.message)}</p>`;
    return;
  }

  allIdeas = data || [];
  const approved = allIdeas.filter(i => i.status === "approved");
  const pending = allIdeas.filter(i => i.status === "pending");
  const approvedEl = document.getElementById("stat-approved-count");
  const pendingEl = document.getElementById("stat-pending-count");
  if (approvedEl) approvedEl.innerText = approved.length;
  if (pendingEl) pendingEl.innerText = pending.length;

  renderedIdeas = await Promise.all(approved.map(async (item) => {
    let signedUrl = null;
    if (item.attachment_url) {
      const { data: s } = await supabase.storage
        .from("idea-attachments")
        .createSignedUrl(item.attachment_url, 3600);
      signedUrl = s?.signedUrl || null;
    }
    return { ...item, signedUrl };
  }));

  applyFilters();
  renderMyIdeas();
}

function applyFilters() {
  let filtered = renderedIdeas;
  if (activeCommitteeFilter !== "all") filtered = filtered.filter(i => i.committee === activeCommitteeFilter);
  if (searchTerm) {
    const q = searchTerm.toLowerCase();
    filtered = filtered.filter(i =>
      (i.title || "").toLowerCase().includes(q) ||
      (i.description || "").toLowerCase().includes(q) ||
      (i.profiles?.username || "").toLowerCase().includes(q)
    );
  }
  renderFeed(filtered);
}

function renderFeed(items) {
  const feedEl = document.getElementById("ideas-feed-container");
  if (!feedEl) return;
  if (items.length === 0) {
    feedEl.innerHTML = `<p class="text-slate-400 font-medium col-span-full text-center py-8">No approved proposals yet.</p>`;
    return;
  }
  feedEl.innerHTML = items.map(item => {
    const canDelete = currentUser && (item.user_id === currentUser.id || isMod());
    return `
    <div class="bg-white p-5 rounded-xl border border-slate-200 shadow-sm flex flex-col justify-between space-y-4">
      <div>
        <div class="flex items-center justify-between mb-2">
          <span class="px-2.5 py-1 rounded-md text-xs font-bold bg-blue-100 text-[#008CC3] uppercase">${escapeHtml(item.committee)}</span>
          <span class="text-xs text-slate-400">${new Date(item.created_at).toLocaleDateString()}</span>
        </div>
        <h4 class="text-base font-bold text-slate-800 mb-1">${escapeHtml(item.title)}</h4>
        <p class="text-xs text-slate-600 leading-relaxed mb-3">${escapeHtml(item.description)}</p>
        ${item.signedUrl ? `
          <div class="mt-2 p-2 bg-slate-50 border rounded-lg flex items-center justify-between text-xs">
            <span class="font-medium">📎 Attachment</span>
            <a href="${item.signedUrl}" target="_blank" class="text-[#00ADEF] font-bold">View</a>
          </div>` : ""}
      </div>
      <div class="pt-3 border-t border-slate-100 text-xs flex justify-between items-center">
        <span class="font-semibold text-slate-500">By @${escapeHtml(item.profiles?.username || "student")}</span>
        <div class="flex items-center space-x-3">
          ${canDelete ? `<button onclick="deleteIdea('${item.id}')" title="Delete post" class="text-slate-400 hover:text-red-600"><i class="fa-solid fa-trash-can"></i></button>` : ""}
          <button onclick="openReport('idea','${item.id}')" title="Report" class="text-red-400 hover:text-red-600"><i class="fa-solid fa-flag"></i></button>
        </div>
      </div>
    </div>
  `;
  }).join("");
}

function renderMyIdeas() {
  const container = document.getElementById("my-ideas-container");
  if (!container || !currentUser) return;
  const mine = allIdeas.filter(i => i.user_id === currentUser.id);
  if (mine.length === 0) {
    container.innerHTML = `<p class="text-xs text-slate-400">You haven't submitted any proposals yet.</p>`;
    return;
  }
  const badgeColor = (status) => {
    if (status === "approved") return "bg-emerald-100 text-emerald-700";
    if (status === "rejected") return "bg-red-100 text-red-700";
    return "bg-amber-100 text-amber-700";
  };
  container.innerHTML = mine.map(item => `
    <div class="border rounded-xl p-3 bg-slate-50 flex items-center justify-between gap-3">
      <div class="min-w-0">
        <div class="flex items-center gap-2">
          <h5 class="font-bold text-xs text-slate-800 truncate">${escapeHtml(item.title)}</h5>
          <span class="px-2 py-0.5 rounded text-[10px] font-bold uppercase ${badgeColor(item.status)}">${escapeHtml(item.status)}</span>
        </div>
        <p class="text-[11px] text-slate-500 truncate mt-0.5">${escapeHtml(item.description)}</p>
      </div>
      <button onclick="deleteIdea('${item.id}')" class="px-2.5 py-1.5 bg-red-50 hover:bg-red-100 text-red-600 rounded-lg text-xs font-bold shrink-0" title="Delete post">
        <i class="fa-solid fa-trash-can"></i>
      </button>
    </div>
  `).join("");
}

window.deleteIdea = (id) => {
  const target = allIdeas.find(i => i.id === id) || pendingIdeas.find(i => i.id === id);
  showConfirm(
    "Delete Proposal?",
    "Are you sure you want to permanently delete this proposal? This action cannot be undone.",
    async () => {
      if (target?.attachment_url) {
        await supabase.storage.from("idea-attachments").remove([target.attachment_url]);
      }
      const { error } = await supabase.from("ideas").delete().eq("id", id);
      if (error) return alert("Delete Error: " + error.message);
      await loadIdeasFeed();
      if (isMod()) await loadModPanel();
    }
  );
};

window.confirmDeleteAccount = () => {
  showConfirm(
    "Delete Account Permanently?",
    "This will permanently delete your account, profile, badges, and all your proposals. This action cannot be undone.",
    async () => {
      const { error } = await supabase.rpc("delete_own_account");
      if (error) return alert("Account Deletion Error: " + error.message);
      await supabase.auth.signOut();
      alert("Your account has been permanently deleted.");
      location.reload();
    }
  );
};

window.filterCommittees = function (committee) {
  activeCommitteeFilter = committee;
  document.querySelectorAll(".filter-btn").forEach(btn => {
    btn.className = "filter-btn px-3 py-1.5 rounded-lg text-xs font-bold bg-slate-100 text-slate-600";
  });
  const active = document.getElementById(`btn-filter-${committee}`);
  if (active) active.className = "filter-btn px-3 py-1.5 rounded-lg text-xs font-bold bg-[#00ADEF] text-white";
  applyFilters();
};

// FIX: debounce search so we don't re-render on every keystroke
window.searchProposals = function () {
  clearTimeout(searchDebounceTimer);
  searchDebounceTimer = setTimeout(() => {
    searchTerm = document.getElementById("feed-search-input")?.value || "";
    applyFilters();
  }, 200);
};

async function loadEvents() {
  const grid = document.getElementById("events-grid");
  if (!grid) return;
  const { data, error } = await supabase.from("events").select("*").order("event_date", { ascending: true });
  if (error) {
    console.error("[loadEvents] error:", error);
    grid.innerHTML = `<p class="text-red-500">Error: ${escapeHtml(error.message)}</p>`;
    return;
  }

  const now = new Date();
  const upcoming = (data || []).filter(e => new Date(e.event_date) >= now);
  const past = (data || []).filter(e => new Date(e.event_date) < now);
  const statEl = document.getElementById("stat-events-count");
  if (statEl) statEl.innerText = upcoming.length;

  const card = (e) => `
    <div class="border rounded-xl p-4 bg-slate-50">
      <div class="flex justify-between mb-2">
        <span class="text-xs font-bold uppercase text-[#008CC3]">${escapeHtml(e.committee)}</span>
        <span class="text-xs text-slate-500">${new Date(e.event_date).toLocaleDateString()}</span>
      </div>
      <h4 class="font-bold mb-1">${escapeHtml(e.title)}</h4>
      <p class="text-xs text-slate-600 mb-2">${escapeHtml(e.description)}</p>
      <p class="text-xs text-slate-500"><i class="fa-solid fa-location-dot mr-1"></i>${escapeHtml(e.location)}</p>
    </div>`;

  grid.innerHTML = `
    <div class="col-span-full">
      <h4 class="font-bold text-slate-700 mb-2">Upcoming</h4>
      <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
        ${upcoming.length ? upcoming.map(card).join("") : `<p class="text-sm text-slate-400">No upcoming events.</p>`}
      </div>
    </div>
    <div class="col-span-full mt-6">
      <h4 class="font-bold text-slate-700 mb-2">Past</h4>
      <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
        ${past.length ? past.map(card).join("") : `<p class="text-sm text-slate-400">No past events.</p>`}
      </div>
    </div>`;
}

async function handleEventSubmit(e) {
  e?.preventDefault?.();
  if (lockedForms.has("handleEventSubmit")) return;
  lockedForms.add("handleEventSubmit");
  try { await handleEventSubmitInner(e); } finally { lockedForms.delete("handleEventSubmit"); }
}

async function handleEventSubmitInner(e) {
  e.preventDefault();
  if (!currentUser) return alert("Please sign in.");
  const title = document.getElementById("evt-title").value.trim();
  const date = document.getElementById("evt-date").value;
  const location = document.getElementById("evt-location").value.trim();
  const committee = document.getElementById("evt-committee").value;
  const description = document.getElementById("evt-description").value.trim();
  if (!title || !date || !location || !description) return alert("Fill all fields.");

  const { error } = await supabase.from("events").insert([{
    created_by: currentUser.id,
    title,
    description,
    event_date: new Date(date).toISOString(),
    location,
    committee,
  }]);
  if (error) return alert("Error: " + error.message);
  alert("Event published!");
  closeEventModal();
  e.target.reset();
  await loadEvents();
}

async function loadSpotlight() {
  // FIX: surface errors instead of silently swallowing
  try {
    const { data, error } = await supabase
      .from("monthly_issues")
      .select("*")
      .eq("is_active", true)
      .limit(1)
      .maybeSingle();
    if (error) {
      console.error("[loadSpotlight] error:", error);
      return;
    }
    if (data) {
      const t = document.getElementById("spotlight-title");
      const d = document.getElementById("spotlight-description");
      const img = document.getElementById("spotlight-image");
      if (t) t.innerText = data.title;
      if (d) d.innerText = data.description;
      if (data.image_url && img) img.src = data.image_url;
    }
  } catch (err) {
    console.error("[loadSpotlight] unexpected error:", err);
  }
}

async function loadModPanel() {
  if (!isMod()) return;

  // FIX: explicitly clear any stale inline display so the section can show
  const modSection = document.getElementById("sec-moderation");
  if (modSection) modSection.style.display = "";

  const { data: pend, error: pendErr } = await supabase
    .from("ideas")
    .select("*, profiles!ideas_user_id_fkey(username)")
    .eq("status", "pending")
    .order("created_at", { ascending: false });

  if (pendErr) console.error("[loadModPanel] pending fetch error:", pendErr);
  pendingIdeas = pend || [];

  const cont = document.getElementById("pending-ideas-container");
  if (cont) {
    cont.innerHTML = pendingIdeas.length ? pendingIdeas.map(p => `
      <div class="border rounded-lg p-3 bg-amber-50">
        <div class="flex justify-between items-start">
          <div>
            <h5 class="font-bold text-sm">${escapeHtml(p.title)} <span class="text-xs bg-blue-100 text-[#008CC3] px-2 py-0.5 rounded uppercase">${escapeHtml(p.committee)}</span></h5>
            <p class="text-xs text-slate-600 mt-1">${escapeHtml(p.description)}</p>
            <p class="text-[10px] text-slate-400 mt-1">by @${escapeHtml(p.profiles?.username || "?")}</p>
          </div>
          <div class="flex space-x-2 ml-2">
            <button onclick="approveIdea('${p.id}')" class="px-3 py-1 bg-emerald-600 text-white text-xs font-bold rounded touch-btn" title="Approve">✓</button>
            <button onclick="rejectIdea('${p.id}')" class="px-3 py-1 bg-amber-600 text-white text-xs font-bold rounded touch-btn" title="Reject">✗</button>
            <button onclick="deleteIdea('${p.id}')" class="px-3 py-1 bg-red-600 text-white text-xs font-bold rounded touch-btn" title="Delete"><i class="fa-solid fa-trash-can"></i></button>
          </div>
        </div>
      </div>
    `).join("") : `<p class="text-xs text-slate-400">No pending proposals.</p>`;
  }

  const { data: reps, error: repsErr } = await supabase
    .from("reports")
    .select("*, profiles!reports_reporter_id_fkey(username)")
    .eq("status", "open")
    .order("created_at", { ascending: false });

  if (repsErr) console.error("[loadModPanel] reports fetch error:", repsErr);

  const rc = document.getElementById("reports-container");
  if (rc) {
    rc.innerHTML = (reps || []).length ? reps.map(r => `
      <div class="border rounded-lg p-3 bg-red-50">
        <div class="flex justify-between items-start">
          <div>
            <h5 class="font-bold text-sm">${escapeHtml(r.reason)} — ${escapeHtml(r.target_type)}</h5>
            <p class="text-xs text-slate-600">${escapeHtml(r.details || "")}</p>
            <p class="text-[10px] text-slate-400">by @${escapeHtml(r.profiles?.username || "?")}</p>
          </div>
          <div class="flex space-x-2">
            <button onclick="resolveReport('${r.id}','dismissed')" class="px-3 py-1 bg-slate-500 text-white text-xs font-bold rounded touch-btn">Dismiss</button>
            <button onclick="resolveReport('${r.id}','resolved')" class="px-3 py-1 bg-emerald-600 text-white text-xs font-bold rounded touch-btn">Resolve</button>
          </div>
        </div>
      </div>
    `).join("") : `<p class="text-xs text-slate-400">No open reports.</p>`;
  }
}

window.approveIdea = async (id) => {
  if (!isMod()) return;
  const { error } = await supabase.from("ideas").update({ status: "approved", reviewed_by: currentUser.id }).eq("id", id);
  if (error) return alert("Error: " + error.message);
  await loadIdeasFeed();
  await loadModPanel();
};

window.rejectIdea = (id) => {
  if (!isMod()) return;
  showConfirm("Reject Submission?", "Are you sure you want to reject this submission?", async () => {
    const { error } = await supabase.from("ideas").update({ status: "rejected", reviewed_by: currentUser.id }).eq("id", id);
    if (error) return alert("Error: " + error.message);
    await loadIdeasFeed();
    await loadModPanel();
  });
};

window.resolveReport = async (id, status) => {
  if (!isMod()) return;
  const { error } = await supabase.from("reports").update({ status, resolved_by: currentUser.id }).eq("id", id);
  if (error) return alert("Error: " + error.message);
  await loadModPanel();
};

window.assignBadge = async () => {
  if (!isMod()) return;
  const uname = document.getElementById("badge-user-username").value.trim().replace(/^@/, "");
  const badgeId = document.getElementById("badge-select").value;
  if (!uname || !badgeId) return alert("Fill username & badge.");

  const { data: profile } = await supabase.from("profiles").select("id").eq("username", uname).maybeSingle();
  if (!profile) return alert("User not found.");

  const { error } = await supabase.from("user_badges").upsert({
    user_id: profile.id,
    badge_id: badgeId,
    assigned_by: currentUser.id,
  });
  if (error) return alert("Error: " + error.message);
  alert("Badge assigned!");
};

window.updateUserRole = async () => {
  if (!isPresident()) return alert("Only the President can change roles.");
  const uname = document.getElementById("role-username").value.trim().replace(/^@/, "");
  const role = document.getElementById("role-select").value;
  if (!uname) return alert("Enter username.");
  if (role === "president") return alert("There can only be one President.");

  const { data: profile } = await supabase.from("profiles").select("id").eq("username", uname).maybeSingle();
  if (!profile) return alert("User not found.");

  const { error } = await supabase.rpc("set_user_role", { target: profile.id, new_role: role });
  if (error) return alert("Error: " + error.message);
  alert("Role updated!");
};

window.openReport = (type, id) => {
  reportTarget = { type, id };
  document.getElementById("report-modal").classList.remove("hidden");
};
window.closeReportModal = () => document.getElementById("report-modal").classList.add("hidden");

window.submitReport = async () => {
  if (!reportTarget || !currentUser) return;
  const reason = document.getElementById("report-reason").value;
  const details = document.getElementById("report-details").value.trim();
  const { error } = await supabase.from("reports").insert([{
    reporter_id: currentUser.id,
    target_type: reportTarget.type,
    target_id: reportTarget.id,
    reason,
    details,
  }]);
  if (error) return alert("Error: " + error.message);
  alert("Report submitted.");
  closeReportModal();
};

function escapeHtml(str) {
  if (!str) return "";
  return str.replace(/[&<>"']/g, m => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]));
}

const PRIVACY_POLICY_HTML = `
  <p class="text-xs text-slate-500"><strong>Effective date:</strong> December 13, 2026 &nbsp;|&nbsp; <strong>Data controller:</strong> UNICEF Club, American School of Dhahran (ASD) &nbsp;|&nbsp; <strong>Contact:</strong> unicef@unicef.asd</p>
  <p>This policy explains what information the UNICEF ASD Chapter Hub ("the Hub," "we," "us") collects, why, who can see it, and what you can ask us to do with it. It is consistent with ASD's privacy policy.</p>

  <h4 class="font-bold text-slate-800 pt-2">1. Who can use the Hub</h4>
  <p>The Hub is open to anyone who has the link. It is intended for users aged 13 and older. We do not verify age or ASD enrollment — access is on an honor-system basis. If you are under 13, please do not use the Hub.</p>

  <h4 class="font-bold text-slate-800 pt-2">2. What we collect</h4>
  <ul class="list-disc pl-5 space-y-1">
    <li><strong>Account information:</strong> name, email address, user ID, role, badges, and account creation details. (We do not collect bios, avatars, or grade level.)</li>
    <li><strong>Content you submit:</strong> proposals/ideas, event details, uploaded files, and reports you file about other content.</li>
    <li><strong>Authentication data:</strong> if you sign in with GitHub, we receive your email and username from GitHub. Otherwise we use email/password authentication.</li>
    <li><strong>Essential session storage:</strong> the Hub uses no cookies and no analytics or tracking. Your browser stores only the login session needed to keep you signed in.</li>
  </ul>

  <h4 class="font-bold text-slate-800 pt-2">3. Why we collect it</h4>
  <ul class="list-disc pl-5 space-y-1">
    <li>To run club communication, event scheduling, and committee initiatives</li>
    <li>To review and approve proposals through the exec-approval queue</li>
    <li>To moderate content and handle reports</li>
    <li>To contact members by email about club matters</li>
    <li>Ideas may be used for club initiatives and records</li>
  </ul>

  <h4 class="font-bold text-slate-800 pt-2">4. Who can see your data</h4>
  <ul class="list-disc pl-5 space-y-1">
    <li>Members can see approved ideas and their own pending submissions.</li>
    <li>Moderators and the President (Admin) can see all content, review reports, and manage the approval queue.</li>
    <li>Uploaded files are private. They become downloadable only after the related proposal is approved.</li>
    <li>We do not sell or share your data with third parties. Our only service providers are Supabase (database, authentication, and file storage, hosted in Southeast Asia) if you choose it, GitHub (sign-in only), and, if you use the AI Proposal Coach, Anthropic (the maker of Claude), which receives the messages you type to the coach. Do not type personal information into the coach.</li>
  </ul>

  <h4 class="font-bold text-slate-800 pt-2">5. Uploads and other people's information</h4>
  <p>Uploads are meant to contain UNICEF-related ideas and materials only. Content that is not appropriate will not be approved by moderators. If you upload anything containing another person's personal information or photo, you must have their consent to share it.</p>

  <h4 class="font-bold text-slate-800 pt-2">6. Reporting and moderation</h4>
  <p>If you believe content is inappropriate, you can report it. Moderators and the President will review the report and decide on consequences, which may include removing the content.</p>

  <h4 class="font-bold text-slate-800 pt-2">7. Retention and deletion</h4>
  <ul class="list-disc pl-5 space-y-1">
    <li>You may delete your own proposals (both pending and approved) at any time from the feed or your Account tab.</li>
    <li>Moderators and the President may also delete any proposal that violates club rules.</li>
    <li>You may permanently delete your own account at any time using the "Delete Account" option in your Account tab. Deleting your account immediately removes your profile, authentication record, badges, uploaded files, and submitted proposals.</li>
    <li>To request access to or correction of your data, contact unicef@unicef.asd.</li>
  </ul>

  <h4 class="font-bold text-slate-800 pt-2">8. Changes to this policy</h4>
  <p>We may update this policy from time to time. The effective date above will change when we do.</p>
`;

window.openPrivacyPolicy = () => {
  const content = document.getElementById("privacy-content");
  if (content && !content.dataset.rendered) {
    content.innerHTML = PRIVACY_POLICY_HTML;
    content.dataset.rendered = "true";
  }
  document.getElementById("privacy-modal").classList.remove("hidden");
};

window.closePrivacyPolicy = () => document.getElementById("privacy-modal").classList.add("hidden");

window.openProposalModal = () => document.getElementById("proposal-modal").classList.remove("hidden");
window.closeProposalModal = () => document.getElementById("proposal-modal").classList.add("hidden");
window.openEventModal = () => document.getElementById("event-modal").classList.remove("hidden");
window.closeEventModal = () => document.getElementById("event-modal").classList.add("hidden");
window.navigateToHome = () => window.scrollTo({ top: 0, behavior: "smooth" });

window.showConfirm = (title, message, cb) => {
  document.getElementById("confirm-title").innerText = title;
  document.getElementById("confirm-message").innerText = message;
  confirmCallback = cb;
  document.getElementById("confirm-modal").classList.remove("hidden");
};
window.closeConfirm = () => {
  document.getElementById("confirm-modal").classList.add("hidden");
  confirmCallback = null;
};

// FIX: use closest() so clicks on child icons still work
document.addEventListener("click", (e) => {
  if (e.target.closest("#confirm-ok-btn") && confirmCallback) {
    const cb = confirmCallback;
    closeConfirm();
    cb();
  }
});

// FIX: use ONLY inline display — no class/style conflict
window.switchTab = function (tabName) {
  if (tabName === "moderation" && !isMod()) {
    tabName = "feed";
  }
  ["feed", "events", "spotlight", "moderation", "account"].forEach(t => {
    const sec = document.getElementById(`sec-${t}`);
    const btn = document.getElementById(`tab-btn-${t}`);
    if (sec) {
      const shouldShow = (t === tabName) && !(t === "moderation" && !isMod());
      sec.classList.toggle("hidden", !shouldShow);
      sec.style.display = shouldShow ? "block" : "none";
    }
    if (btn) {
      btn.className = t === tabName
        ? "nav-tab-btn px-3 py-2 text-sm font-semibold text-[#00ADEF] border-b-2 border-[#00ADEF] whitespace-nowrap"
        : "nav-tab-btn px-3 py-2 text-sm font-semibold text-slate-600 border-b-2 border-transparent whitespace-nowrap";
    }
  });
};