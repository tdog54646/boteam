// Map offsets in textContent to a DOM range without changing the user's selection.
export function textRange(source: Node, startOffset: number, endOffset: number) {
  if (!Number.isSafeInteger(startOffset) || !Number.isSafeInteger(endOffset) || startOffset < 0 || endOffset <= startOffset) return null;
  const walker = document.createTreeWalker(source, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let offset = 0, started = false;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const next = offset + (node.nodeValue?.length ?? 0);
    if (!started && next > startOffset) {
      range.setStart(node, startOffset - offset);
      started = true;
    }
    if (started && next >= endOffset) {
      range.setEnd(node, endOffset - offset);
      return range;
    }
    offset = next;
  }
  return null;
}
