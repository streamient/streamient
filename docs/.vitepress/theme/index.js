import DefaultTheme from 'vitepress/theme';
import { useRoute, withBase } from 'vitepress';
import { enhanceAppWithTabs } from 'vitepress-plugin-tabs/client';
import { defineAsyncComponent, defineComponent, h } from 'vue';
import './custom.css';

export default {
    extends: DefaultTheme,
    enhanceApp({ app }) {
        enhanceAppWithTabs(app);
        // Load the reference only on API pages, with the existing VitePress context.
        app.component('StreamientOpenapi', defineAsyncComponent(async () => {
            const [openapi, { default: spec }] = await Promise.all([
                import('vitepress-openapi/client'),
                import('../data/openapi.json'),
            ]);
            if (!document.querySelector('link[data-streamient-openapi-style]')) {
                const stylesheet = document.createElement('link');
                stylesheet.rel = 'stylesheet';
                stylesheet.href = withBase('/vitepress-openapi.css');
                stylesheet.dataset.streamientOpenapiStyle = '';
                document.head.append(stylesheet);
            }
            openapi.useOpenapi({ spec });
            openapi.useTheme({
                markdown: {
                    config: (md) => md.set({ breaks: false }),
                },
            });
            openapi.theme.enhanceApp({ app });
            return defineComponent({
                setup() {
                    const route = useRoute();
                    return () => {
                        const operationId = route.data.params?.operationId;
                        return operationId ? h(openapi.OAOperation, { operationId }) : h(openapi.OASpec);
                    };
                },
            });
        }));
    },
};
