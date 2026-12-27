import { useState } from "react";

export default function DiscoveryFilter({ provider, initial, onSave }) {
  const [values, setValues] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const field = name => ({
    value: values[name] || "",
    onChange: e => setValues({ ...values, [name]: e.target.value }),
    className: "bg-transparent border rounded px-2 py-1",
    disabled: saving,
  });
  async function save() {
    setSaving(true);
    setError("");
    try {
      const response = await fetch("/api/providers/discovery?provider=" + encodeURIComponent(provider), {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(values),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Unable to update discovery");
      onSave(data);
    } catch (e) {
      setError(e.message);
    } finally {
      setSaving(false);
    }
  }
  return (
    <details className="mb-3 text-sm">
      <summary className="cursor-pointer">Model discovery · {initial.mode || "all"}</summary>
      <div className="flex flex-wrap gap-2 my-2">
        <select aria-label="Model discovery" {...field("mode")}>
          <option value="all">All prices</option>
          <option value="free">Free only</option>
          <option value="paid">Paid only</option>
          <option value=":free">ID ends in :free</option>
          <option value="custom">Custom patterns</option>
        </select>
        {["include", "exclude", "marker"].map(name => (
          <label key={name}>{name} <input {...field(name)} maxLength={256} /></label>
        ))}
        <button type="button" disabled={saving} onClick={save}>Save and refresh</button>
      </div>
      <p>Include and exclude match the whole ID. Use * for any text. Free falls back to :free or your marker when pricing is unknown. Clear patterns to reset.</p>
      {error && <p role="alert">{error}</p>}
    </details>
  );
}
