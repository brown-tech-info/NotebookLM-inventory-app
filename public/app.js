const $ = (id) => document.getElementById(id);
let csrf;
let inventories = [];
let selectedId = "";
let activeId = null;
let requesting = false;
let refreshing = false;
let profileListKey = "";
let selectionInitialized = false;

function message(text, error = false) {
  $("message").textContent = text;
  $("message").className = error ? "warning" : "";
}

async function api(url, data) {
  const response = await fetch(url, {
    method: data === undefined ? "GET" : "POST",
    headers: {
      "X-Inventory-Token": csrf,
      ...(data === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });
  if (!response.ok) {
    const result = await response.json();
    throw new Error(result.error || `HTTP ${response.status}`);
  }
  return response;
}

function element(tag, text, className) {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  if (className) el.className = className;
  return el;
}

function link(text, url) {
  const el = element("a", text);
  try {
    if (!["https:", "http:"].includes(new URL(url).protocol))
      return element("span", text);
    el.href = url;
    el.target = "_blank";
    el.rel = "noreferrer";
  } catch {
    return element("span", text);
  }
  return el;
}

function selected() {
  return inventories.find((inventory) => inventory.id === selectedId);
}

function settings() {
  return {
    profile:
      $("profile").value === "__manual"
        ? $("profile-directory").value.trim()
        : $("profile").value,
    homeUrl: $("home-url").value.trim(),
    downloadFiles: $("download").checked,
  };
}

function render() {
  const inventory = selected();
  $("start").disabled = !!activeId || requesting;
  $("stop").disabled = !activeId;
  $("exports").hidden = !inventory;
  $("resume").disabled =
    !!activeId || requesting || inventory?.status === "complete";
  $("models").disabled = !!activeId || requesting;
  $("login").disabled = !!activeId || requesting;
  $("new-scan").disabled = !!activeId || requesting;
  $("save-scan").disabled = !!activeId || requesting || !inventory;
  $("summarize").disabled =
    !!activeId ||
    requesting ||
    !inventory ||
    !$("consent").checked ||
    !$("model").value;
  if (!inventory) {
    $("stats").replaceChildren();
    $("warnings").replaceChildren();
    $("run-path").textContent = "";
    $("activity").textContent = "";
    $("notebooks").replaceChildren(
      element(
        "p",
        "Choose a Chrome profile and click Connect & scan, or open a previous scan from the list.",
        "muted",
      ),
    );
    return;
  }
  const sources = inventory.notebooks.flatMap((n) => n.sources);
  $("stats").replaceChildren(
    ...[
      [inventory.notebooks.length, "Notebooks"],
      [sources.length, "Sources recorded"],
      [
        sources.filter((s) => s.download === "downloaded").length,
        "Originals recovered",
      ],
      [inventory.status, "Scan status"],
    ].map(([value, title]) => {
      const box = element("div", undefined, "stat");
      box.append(element("strong", String(value)), element("span", title));
      return box;
    }),
  );
  $("run-path").textContent =
    `Package folder: ${$("output-root").textContent}\\${inventory.id}`;
  $("warnings").replaceChildren(
    ...inventory.issues.map((issue) => element("p", issue, "warning")),
  );
  const needle = $("search").value.toLowerCase();
  const notebooks = inventory.notebooks.filter((n) =>
    JSON.stringify(n).toLowerCase().includes(needle),
  );
  $("notebooks").replaceChildren(
    ...notebooks.map((notebook) => {
      const card = element("article", undefined, "notebook");
      const heading = element("h3");
      heading.append(
        link(notebook.title, notebook.url),
        element("span", notebook.status, `status ${notebook.status}`),
      );
      card.append(
        heading,
        element(
          "p",
          notebook.description ||
            "Observed description: not exposed by the UI.",
          "muted",
        ),
      );
      if (notebook.aiDescription)
        card.append(
          element("p", `AI inference from titles: ${notebook.aiDescription}`),
        );
      card.append(
        element(
          "p",
          `${notebook.sources.length} sources recorded / ${notebook.expectedSourceCount ?? "unknown"} expected. ${notebook.notes.length} note titles and ${notebook.artifacts.length} artifact titles visible (not verified totals).`,
          "muted",
        ),
      );
      if (notebook.notes.length)
        card.append(
          element("p", `Notes: ${notebook.notes.join("; ")}`, "muted"),
        );
      if (notebook.artifacts.length)
        card.append(
          element("p", `Artifacts: ${notebook.artifacts.join("; ")}`, "muted"),
        );
      for (const issue of notebook.issues)
        card.append(element("p", issue, "warning"));
      const table = element("table");
      const head = element("tr");
      for (const title of ["Source", "Type / original URL", "Recovery"])
        head.append(element("th", title));
      const thead = element("thead");
      thead.append(head);
      const tbody = element("tbody");
      for (const source of notebook.sources) {
        const row = element("tr");
        const title = element("td", source.title);
        const origin = element("td");
        origin.append(element("div", source.type));
        if (source.url) origin.append(link("Open original", source.url));
        const recovery = element("td", source.download);
        if (source.localPath)
          recovery.append(element("code", source.localPath));
        if (source.issue)
          recovery.append(element("div", source.issue, "warning"));
        row.append(title, origin, recovery);
        tbody.append(row);
      }
      table.append(thead, tbody);
      const wrapper = element("div", undefined, "table-wrap");
      wrapper.append(table);
      card.append(wrapper);
      return card;
    }),
  );
  $("activity").textContent = inventory.events
    .map(
      (event) => `${new Date(event.at).toLocaleTimeString()}  ${event.message}`,
    )
    .join("\n");
  $("activity").scrollTop = $("activity").scrollHeight;
}

async function refresh() {
  if (refreshing) return;
  refreshing = true;
  try {
    const bootstrap = await fetch("/api/bootstrap").then((response) =>
      response.json(),
    );
    csrf = bootstrap.csrf;
    activeId = bootstrap.active;
    $("output-root").textContent = bootstrap.outputRoot;
    const nextKey = JSON.stringify([bootstrap.profiles, bootstrap.notice]);
    if (profileListKey !== nextKey) {
      profileListKey = nextKey;
      const previous = $("profile").value;
      const placeholder = element("option", "Choose a Chrome profile");
      placeholder.value = "";
      const manual = element("option", "Enter a profile directory manually...");
      manual.value = "__manual";
      $("profile").replaceChildren(
        placeholder,
        ...bootstrap.profiles.map((profile) => {
          const option = element(
            "option",
            `${profile.name} (${profile.directory})`,
          );
          option.value = profile.directory;
          return option;
        }),
        manual,
      );
      $("profile").value = [...$("profile").options].some(
        (option) => option.value === previous,
      )
        ? previous
        : "";
      $("profile-notice").textContent =
        bootstrap.notice ||
        "Choose the profile where you use Google notebooks. The extension must be installed in that profile.";
    }
    inventories = await (await api("/api/inventories")).json();
    if (!selectionInitialized) {
      selectedId = activeId || inventories[0]?.id || "";
      selectionInitialized = true;
    }
    if (
      selectedId &&
      !inventories.some((inventory) => inventory.id === selectedId)
    )
      selectedId = "";
    const newOption = element("option", "New scan");
    newOption.value = "";
    $("runs").replaceChildren(
      newOption,
      ...inventories.map((inventory) => {
        const option = element(
          "option",
          `${inventory.name || `${new Date(inventory.startedAt).toLocaleString()} (automatic checkpoint)`} — ${inventory.status}`,
        );
        option.value = inventory.id;
        return option;
      }),
    );
    $("runs").value = selectedId;
    render();
  } finally {
    refreshing = false;
  }
}

async function action(operation) {
  requesting = true;
  render();
  try {
    await operation();
  } catch (error) {
    message(error.message, true);
  } finally {
    requesting = false;
    await refresh().catch((error) => message(error.message, true));
  }
}

$("scan-form").addEventListener("submit", (event) => {
  event.preventDefault();
  void action(async () => {
    const result = await (
      await api("/api/scan", {
        settings: settings(),
        extensionToken: $("extension-token").value || undefined,
      })
    ).json();
    $("extension-token").value = "";
    selectedId = result.id;
    message(
      "Scan started. Approve the connection in Chrome. Progress is saved after every source.",
    );
  });
});
$("profile").addEventListener("change", () => {
  const manual = $("profile").value === "__manual";
  $("manual-profile").hidden = !manual;
  $("profile-directory").required = manual;
});
$("stop").addEventListener(
  "click",
  () =>
    void action(async () => {
      const result = await (await api("/api/stop", {})).json();
      message(result.message);
    }),
);
$("resume").addEventListener(
  "click",
  () =>
    void action(async () => {
      const inventory = selected();
      if (!inventory) return;
      await api("/api/scan", {
        settings: inventory.settings,
        resumeId: inventory.id,
        extensionToken: $("extension-token").value || undefined,
      });
      $("extension-token").value = "";
      message(
        "Resuming the original account/profile. Retrying incomplete notebooks.",
      );
    }),
);
$("refresh").addEventListener(
  "click",
  () => void refresh().catch((error) => message(error.message, true)),
);
$("new-scan").addEventListener("click", () => {
  selectedId = "";
  selectionInitialized = true;
  $("runs").value = "";
  $("search").value = "";
  $("consent").checked = false;
  render();
  message(
    "New scan ready. Previous scans and downloaded files are preserved in scan history.",
  );
});
$("save-scan").addEventListener("click", () => {
  const inventory = selected();
  if (!inventory) return;
  $("scan-name").value =
    inventory.name || `Scan ${new Date(inventory.startedAt).toLocaleString()}`;
  $("save-dialog").showModal();
  $("scan-name").focus();
});
$("save-cancel").addEventListener("click", () => $("save-dialog").close());
$("save-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const id = selectedId;
  const name = $("scan-name").value.trim();
  if (!name) {
    $("scan-name").setCustomValidity("Enter a scan name.");
    $("scan-name").reportValidity();
    return;
  }
  $("save-dialog").close();
  void action(async () => {
    await api(`/api/inventories/${id}/save`, { name });
    message(`Saved scan "${name}". Open it any time from scan history.`);
  });
});
$("scan-name").addEventListener("input", () =>
  $("scan-name").setCustomValidity(""),
);
$("runs").addEventListener("change", () => {
  selectedId = $("runs").value;
  $("consent").checked = false;
  render();
});
$("search").addEventListener("input", render);
$("consent").addEventListener("change", render);
$("model").addEventListener("change", render);
$("login").addEventListener(
  "click",
  () =>
    void action(async () => {
      message("Starting GitHub device authorization...");
      const login = await (await api("/api/login", {})).json();
      $("login-url").href = login.verificationUri;
      $("login-code").textContent = login.userCode;
      $("login-panel").hidden = false;
      try {
        const result = await (await api("/api/login/complete", {})).json();
        message(result.message);
        await loadModels();
      } catch (error) {
        $("copilot-status").textContent = error.message;
        $("copilot-status").className = "warning";
        throw error;
      } finally {
        $("login-panel").hidden = true;
        $("login-code").textContent = "";
        $("login-url").removeAttribute("href");
      }
    }),
);
$("login-cancel").addEventListener("click", () => {
  void api("/api/login/cancel", {}).catch((error) =>
    message(error.message, true),
  );
});
$("models").addEventListener("click", () => void action(loadModels));
async function loadModels() {
  $("copilot-status").textContent =
    "Checking Copilot authentication and available models...";
  $("copilot-status").className = "";
  try {
    const models = await (await api("/api/models", {})).json();
    if (!models.length)
      throw new Error(
        "No Copilot models were returned. Check your subscription and organization model policies.",
      );
    const previous = $("model").value;
    $("model").replaceChildren(
      ...models.map((model) => {
        const option = element("option", model.name || model.id);
        option.value = model.id;
        return option;
      }),
    );
    if (models.some((model) => model.id === previous))
      $("model").value = previous;
    $("copilot-status").textContent =
      `Loaded ${models.length} Copilot models. Choose a model to use.`;
    message(`Loaded ${models.length} Copilot models.`);
  } catch (error) {
    const placeholder = element(
      "option",
      "Models unavailable — see sign-in status",
    );
    placeholder.value = "";
    $("model").replaceChildren(placeholder);
    $("copilot-status").textContent = error.message;
    $("copilot-status").className = "warning";
    throw error;
  }
}
$("summarize").addEventListener(
  "click",
  () =>
    void action(async () => {
      if (!$("consent").checked) throw new Error("Consent is required.");
      message(
        "Sending notebook/source titles only to your selected Copilot model...",
      );
      await api("/api/summarize", {
        id: selectedId,
        model: $("model").value,
        consent: true,
      });
      $("consent").checked = false;
      message(
        "Title-based descriptions saved. They are labelled separately from observed descriptions.",
      );
    }),
);
for (const button of document.querySelectorAll("[data-export]")) {
  button.addEventListener(
    "click",
    () =>
      void action(async () => {
        const filename = button.dataset.export;
        const response = await api(`/api/export/${selectedId}/${filename}`);
        const url = URL.createObjectURL(await response.blob());
        const anchor = element("a");
        anchor.href = url;
        anchor.download = filename;
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }),
  );
}
await refresh().catch((error) => message(error.message, true));
setInterval(() => {
  if (activeId && !requesting)
    void refresh().catch((error) => message(error.message, true));
}, 2500);
