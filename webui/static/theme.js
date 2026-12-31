// Runs before the page is drawn, so the saved theme doesn't flash.
const saved = localStorage.getItem("theme");
if (saved) document.documentElement.dataset.theme = saved;
