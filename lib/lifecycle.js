// Worker girisleri es zamanli calisabilir; fabrika sifirlamasi hepsini bekler.
let barrier = Promise.resolve();
const active = new Set();

export function runOperation(task) {
  const result = barrier.then(task);
  active.add(result);
  void result.then(() => active.delete(result), () => active.delete(result));
  return result;
}

export function runExclusive(task) {
  const previous = [...active];
  const result = barrier.then(async () => {
    await Promise.allSettled(previous);
    return task();
  });
  barrier = result.then(() => {}, () => {});
  return result;
}
