<<<<<<< HEAD
=======

>>>>>>> 01b86091be64a78bb97fca7d10bf9f7b909e5dc5
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
    plugins: [react()],
    server: {
        host: 'localhost',
        port: 5173,
        strictPort: true,
        watch: {
            ignored: [
                '**/node_modules/**',
                '**/AppData/Roaming/Antigravity IDE/**'
            ]
        }
    }
});
