import {defineConfig} from 'vite';
import {svelte} from '@sveltejs/vite-plugin-svelte';
export default defineConfig({plugins:[svelte()],build:{lib:{entry:'src/index.ts',formats:['cjs'],fileName:()=> 'index.js',cssFileName:'index'},rollupOptions:{external:['siyuan']},minify:true}});
