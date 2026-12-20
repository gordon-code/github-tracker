import "./static-pages.css";

try {
  if (localStorage.getItem("github-tracker:auth-token") !== null) {
    location.replace("/app");
  }
} catch {
  // Ignore storage access errors (e.g., restricted/private contexts)
}
