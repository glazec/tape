export function useRouter() {
  function navigate(path: string) {
    const url = new URL(path, "https://example.invalid");
    if (!["/dashboard", "/meetings/demo"].includes(url.pathname)) {
      throw new Error("Unexpected navigation: " + path);
    }
    document.body.dataset.route = path;
    window.dispatchEvent(new CustomEvent("navigate", { detail: path }));
  }
  return { refresh() {}, prefetch() {}, replace: navigate, push: navigate };
}
