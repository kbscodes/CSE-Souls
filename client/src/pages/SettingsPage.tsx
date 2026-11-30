import { useNavigate } from 'react-router-dom';
import { SettingsPanel } from '../components/SettingsPanel';

/** The site's Settings page, at /settings. The same panel as the game's pause menu; works logged out too. */
export function SettingsPage() {
  const navigate = useNavigate();
  const goBack = () => {
    // Only within this site: react-router counts its own history entries.
    const index = (window.history.state as { idx?: number } | null)?.idx ?? 0;
    if (index > 0) navigate(-1);
    else navigate('/');
  };
  return (
    <div className="page settings-page">
      <SettingsPanel onBack={goBack} />
    </div>
  );
}

export default SettingsPage;
