const GREETING =
  "Hi! What are you thinking of: an event, a fundraiser, a media project or an awareness campaign? A rough idea is fine.";

/**
 * @param {object} supabase            your existing Supabase client
 * @param {object} opts
 * @param {object} opts.fields         CSS selectors for your proposal form
 * @param {Function} opts.openProposal opens your modal (must not reset a form that's already open)
 */
export function initAiCoach(supabase, { fields, openProposal }) {
  const $ = (id) => document.getElementById(id);
  const dialog = $("coach"), log = $("coach-log"), input = $("coach-input");
  const send = $("coach-send"), fillBar = $("coach-fill-bar"), fill = $("coach-fill");

  let history = [];
  let proposal = null;
  let busy = false;
  let session = 0; // bumps on reset so late replies are ignored

  // textContent (never innerHTML) keeps model and user text from running as HTML.
  function bubble(text, who) {
    const el = document.createElement("div");
    const style = {
      user: "ml-auto bg-[#0A6E99] text-white",
      assistant: "bg-white border border-slate-200",
      error: "bg-red-50 border border-red-200 text-red-800",
    }[who];
    el.className = `w-fit max-w-[85%] whitespace-pre-wrap break-words rounded-2xl px-4 py-2 text-sm ${style}`;
    el.textContent = text;
    log.appendChild(el);
    log.scrollTop = log.scrollHeight;
    return el;
  }

  function reset() {
    session++;
    history = [];
    proposal = null;
    busy = false;
    send.disabled = false;
    input.value = "";
    log.replaceChildren();
    fillBar.classList.add("hidden");
    bubble(GREETING, "assistant");
  }

  async function sendMessage() {
    const text = input.value.trim();
    if (!text || busy) return;
    const current = session;
    busy = true;
    send.disabled = true;
    input.value = "";
    const mine = bubble(text, "user");
    const typing = bubble("Thinking…", "assistant");

    const { data, error } = await supabase.functions.invoke("proposal-coach", {
      body: { messages: [...history, { role: "user", content: text }].slice(-16) },
    });
    if (current !== session) return;
    typing.remove();
    busy = false;
    send.disabled = false;

    if (error) {
      const detail = await error.context?.json?.().catch(() => null);
      mine.remove();
      input.value = text; // let them retry without retyping
      bubble(
        error.context?.status === 401
          ? "Please sign in to use the coach."
          : detail?.error ?? "Couldn't reach the coach. Check your connection and try again.",
        "error",
      );
      return;
    }

    bubble(data.reply, "assistant");
    const draft = data.ready ? `\n\nCurrent draft:\n${data.title}\n${data.description}` : "";
    history.push(
      { role: "user", content: text },
      { role: "assistant", content: data.reply + draft },
    );

    proposal = data.ready && data.title && data.description ? data : null;
    fillBar.classList.toggle("hidden", !proposal);
    fill.textContent = "✨ Auto-Fill Proposal";
    if (proposal) {
      bubble(`${proposal.title}\nCommittee: ${proposal.committee}\n\n${proposal.description}`, "assistant");
    }
  }

  function setValue(el, value) {
    el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function autoFill() {
    if (!proposal) return;
    const title = document.querySelector(fields.title);
    const committee = document.querySelector(fields.committee);
    const description = document.querySelector(fields.description);
    if (!title || !committee || !description) {
      bubble("I couldn't find the proposal form. Check the field selectors.", "error");
      return;
    }
    // Ask for a second click before replacing something the student typed.
    if ((title.value.trim() || description.value.trim()) && !fill.textContent.startsWith("Replace")) {
      fill.textContent = "Replace what's already in the form";
      return;
    }

    dialog.close();
    openProposal?.();
    setValue(title, proposal.title);
    setValue(description, proposal.description);
    const wanted = proposal.committee.toLowerCase();
    const option = [...committee.options].find(
      (o) => o.value.toLowerCase() === wanted || o.text.trim().toLowerCase() === wanted,
    );
    if (option) setValue(committee, option.value);
    title.focus();
  }

  // Delegated, so it also works for buttons rendered later (e.g. the feed header).
  document.addEventListener("click", (e) => {
    if (!e.target.closest("[data-open-coach]")) return;
    e.preventDefault();
    if (!log.childElementCount) reset();
    dialog.showModal();
    input.focus();
  });
  $("coach-close").addEventListener("click", () => dialog.close());
  $("coach-reset").addEventListener("click", reset);
  send.addEventListener("click", sendMessage);
  fill.addEventListener("click", autoFill);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      sendMessage();
    }
  });

  // Don't leave one student's chat on a shared computer.
  supabase.auth.onAuthStateChange((event) => {
    if (event === "SIGNED_OUT") {
      dialog.close();
      reset();
    }
  });
}
