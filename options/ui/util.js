// GhostTrace - Ayarlar paneli: genel yardimcilar

/** Cagrilari toparlar: son cagridan `wait` ms sonra bir kez calisir. */
export function debounce(fn, wait = 300) {
  let timer = null;
  return (...args) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; fn(...args); }, wait);
  };
}

/** Arama kutusu ve temizleme dugmesini ortak davranisla baglar. */
export function bindSearchInput(input, clearBtn, onChange, { debounceMs = 0, trim = false, focusOnClear = false } = {}) {
  const apply = (value) => {
    const query = trim ? value.trim() : value;
    clearBtn?.classList.toggle('hidden', !query);
    onChange(query);
  };
  const onInput = debounceMs > 0 ? debounce(() => apply(input.value), debounceMs) : () => apply(input.value);
  input?.addEventListener('input', onInput);
  clearBtn?.addEventListener('click', () => {
    input.value = '';
    apply('');
    if (focusOnClear) input.focus();
  });
}
