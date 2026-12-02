// Practice range: shared client behaviour (required-field validation, server errors, submit, confirmation).
(() => {
  function fieldBox(el) {
    return el.closest(".field") || el.parentElement;
  }
  function clearErrors(form) {
    form.querySelectorAll(".field-error").forEach((e) => {
      e.remove();
    });
    form.querySelectorAll("[aria-invalid=true]").forEach((e) => {
      e.removeAttribute("aria-invalid");
    });
  }
  function showError(form, name, msg) {
    var el = form.querySelector('[name="' + name + '"]') || form.querySelector('[data-field="' + name + '"]');
    if (!el) {
      var top = document.createElement("div");
      top.className = "field-error";
      top.setAttribute("role", "alert");
      top.textContent = name + ": " + msg;
      form.prepend(top);
      return;
    }
    el.setAttribute("aria-invalid", "true");
    var e = document.createElement("div");
    e.className = "field-error";
    e.setAttribute("role", "alert");
    e.id = "err-" + name.replace(/[^a-z0-9]/gi, "_");
    e.textContent = msg;
    el.setAttribute("aria-describedby", e.id);
    fieldBox(el).appendChild(e);
  }
  window.hhRangeSubmit = (form, opts) => {
    opts = opts || {};
    clearErrors(form);
    var missing = [];
    form.querySelectorAll("[required]").forEach((el) => {
      var ok =
        el.type === "file"
          ? el.files.length > 0
          : el.type === "checkbox" || el.type === "radio"
            ? form.querySelector('[name="' + el.name + '"]:checked')
            : String(el.value || "").trim();
      if (!ok && missing.indexOf(el.name) < 0) missing.push(el.name);
    });
    if (missing.length) {
      missing.forEach((n) => {
        showError(form, n, "This field is required.");
      });
      return Promise.resolve(false);
    }
    var action = form.getAttribute("data-action");
    return fetch(action, { method: "POST", body: new FormData(form) }).then((r) =>
      r.json().then((j) => {
        if (!r.ok) {
          Object.keys(j.errors || {}).forEach((k) => {
            showError(form, k, j.errors[k]);
          });
          return false;
        }
        if (opts.inline) {
          form.outerHTML = '<div class="success"><h2>' + opts.inline + "</h2><p>We'll be in touch.</p></div>";
        } else if (j.redirect) {
          location.href = j.redirect;
        }
        return true;
      }),
    );
  };
  document.addEventListener("submit", (ev) => {
    var form = ev.target;
    if (!form.hasAttribute("data-action")) return;
    ev.preventDefault();
    window.hhRangeSubmit(form, { inline: form.getAttribute("data-inline-success") });
  });
})();
