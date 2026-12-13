import "./usage-ring.css";

export function Ring({ values, aroundMark = false }: {values: (number | null | undefined)[], aroundMark?: boolean}) {
  const center = aroundMark ? 22 : 12;
  return <svg className={`usage-ring ${values.length > 1 ? "double" : ""}`}
    viewBox={`0 0 ${2 * center} ${2 * center}`} aria-hidden="true">
    {values.map((value, i) => {
      const radius = aroundMark ? 20 - i * 3.5 : i === 0 ? 9.5 : 5.9;
      const known = value != null && Number.isFinite(value);
      return <g key={i} fill="none" strokeWidth={values.length > 1 ? 2.5 : 3}
        transform={`rotate(-90 ${center} ${center})`}>
        <circle className={`ring-track ${known ? "" : "unknown"}`} cx={center} cy={center} r={radius}/>
        {known && value > 0 && <circle className="ring-value" cx={center} cy={center} r={radius}
          pathLength="100" strokeDasharray={`${Math.min(100, value)} 100`}/>}
      </g>;
    })}
  </svg>;
}
