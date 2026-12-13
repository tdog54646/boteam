import { useLanguage } from "./preferences";
import React, { useLayoutEffect, useRef, useState } from "react";
import { Button, Modal, Notice } from "./ui";

export function SketchDialog({ busy, error, onClose, onAdd }: {busy: boolean, error: string, onClose: () => void, onAdd: (canvas: HTMLCanvasElement) => void}) {
  const tr = useLanguage();
  const canvas = useRef<HTMLCanvasElement>(null);
  const activePointer = useRef<number | null>(null);
  const [drawn, setDrawn] = useState(false);

  function clear() {
    const node = canvas.current;
    const ctx = node?.getContext("2d");
    if (!node || !ctx) return;
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, node.width, node.height);
    setDrawn(false);
  }
  useLayoutEffect(clear, []);

  function point(event: React.PointerEvent<HTMLCanvasElement>): [x: number, y: number] {
    const rect = event.currentTarget.getBoundingClientRect();
    return [
      ((event.clientX - rect.left) * event.currentTarget.width) / rect.width,
      ((event.clientY - rect.top) * event.currentTarget.height) / rect.height,
    ];
  }
  function start(event: React.PointerEvent<HTMLCanvasElement>) {
    if (busy || event.button !== 0 || activePointer.current !== null) return;
    const node = event.currentTarget;
    activePointer.current = event.pointerId;
    node.setPointerCapture(event.pointerId);
    const ctx = node.getContext("2d");
    if (!ctx) return;
    const [x, y] = point(event);
    ctx.lineWidth = 3.5;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.fillStyle = ctx.strokeStyle = "#202329";
    ctx.beginPath();
    ctx.arc(x, y, ctx.lineWidth / 2, 0, 2 * Math.PI);
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(x, y);
    setDrawn(true);
  }
  function draw(event: React.PointerEvent<HTMLCanvasElement>) {
    if (activePointer.current !== event.pointerId) return;
    const ctx = event.currentTarget.getContext("2d");
    if (!ctx) return;
    const [x, y] = point(event);
    ctx.lineTo(x, y);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(x, y);
  }
  return (
    <Modal title={tr("绘制草图", "Draw a sketch")} onClose={onClose}>
      <canvas
        width={1024}
        height={640}
        ref={canvas}
        className="sketch-surface"
        aria-label={tr("草图画布", "Sketch canvas")}
        onPointerDown={start}
        onPointerMove={draw}
        onLostPointerCapture={() => {
          activePointer.current = null;
        }}
      />
      <Notice>{error}</Notice>
      <div className="form-actions">
        <Button disabled={!drawn || busy} onClick={clear}>
          {tr("清空画布", "Clear canvas")}
        </Button>
        <Button
          variant="primary"
          busy={busy}
          disabled={!drawn}
          onClick={() => canvas.current && onAdd(canvas.current)}
        >
          {tr("添加到消息", "Add to message")}
        </Button>
      </div>
    </Modal>
  );
}
