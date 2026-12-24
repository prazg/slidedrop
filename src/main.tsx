import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { registerOpenJpegDecoders } from './adapters/ome-tiff/openjpegDecoder';
import { registerZarrCodecs } from './adapters/ome-zarr/localStore';
import { registerCoiAndPwaServiceWorker } from './core/coiBootstrap';
import './index.css';
import App from './App.tsx';

void registerCoiAndPwaServiceWorker();
registerOpenJpegDecoders();
registerZarrCodecs();

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error('Missing #root element in index.html');
}

createRoot(rootElement).render(
  <StrictMode>
    <App />
  </StrictMode>
);
