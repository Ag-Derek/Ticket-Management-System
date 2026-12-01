// Sign-up flow pages (landing, login, profile, ticket, portal) show a row of
// step pills in the top bar; body[data-step] says which one is this page.

// Show only the pill for the current page (based on data-step); hide the rest
export function showCurrentStepPill() {
  var current = Number(document.body.dataset.step || 0);
  document.querySelectorAll('.step-pill').forEach(function (el) {
    var i = Number(el.dataset.step);
    var isCurrent = i === current;
    el.classList.toggle('active', isCurrent);
    el.classList.toggle('step-hidden', !isCurrent);
  });
}
