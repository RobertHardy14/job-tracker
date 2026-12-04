import { useState, type FormEvent } from 'react';
import { api, type ApplicationStatus } from '../api.ts';
import { STATUS_LABEL, STATUS_ORDER } from '../util.ts';

export function AddApplicationForm({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const [company, setCompany] = useState('');
  const [agency, setAgency] = useState('');
  const [role, setRole] = useState('');
  const [location, setLocation] = useState('');
  const [status, setStatus] = useState<ApplicationStatus>('applied');
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      await api.createApplication({ company, agency: agency || null, role: role || null, location: location || null, status });
      onSaved();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <div className="overlay" onClick={onClose}>
      <form className="modal card" onClick={(e) => e.stopPropagation()} onSubmit={submit}>
        <h3>Add application</h3>
        <label>
          Company
          <input required autoFocus value={company} onChange={(e) => setCompany(e.target.value)} />
        </label>
        <label>
          Agency <span className="muted small">(optional, if a consultancy intermediates)</span>
          <input value={agency} onChange={(e) => setAgency(e.target.value)} />
        </label>
        <label>
          Role
          <input value={role} onChange={(e) => setRole(e.target.value)} />
        </label>
        <label>
          Location
          <input value={location} onChange={(e) => setLocation(e.target.value)} />
        </label>
        <label>
          Status
          <select value={status} onChange={(e) => setStatus(e.target.value as ApplicationStatus)}>
            {STATUS_ORDER.map((s) => (
              <option key={s} value={s}>
                {STATUS_LABEL[s]}
              </option>
            ))}
          </select>
        </label>
        {error && <div className="banner error">{error}</div>}
        <div className="actions">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="primary" type="submit">
            Save
          </button>
        </div>
      </form>
    </div>
  );
}
