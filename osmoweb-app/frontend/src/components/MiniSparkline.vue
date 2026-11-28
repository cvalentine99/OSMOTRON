<script setup lang="ts">
import { computed } from 'vue';
import { GOLD } from '@/lib/obsidian';

const props = withDefaults(defineProps<{
    data: number[];
    color?: string;
    height?: number;
    width?: number;
}>(), {
    color: GOLD,
    height: 28,
    width: 88,
});

const points = computed(() => {
    if (!props.data.length) return '';
    const max = Math.max(...props.data);
    const min = Math.min(...props.data);
    const range = max - min || 1;
    return props.data
        .map((v, i) => {
            const x = (i / Math.max(1, props.data.length - 1)) * props.width;
            const y = props.height - ((v - min) / range) * (props.height - 4) - 2;
            return `${x.toFixed(1)},${y.toFixed(1)}`;
        })
        .join(' ');
});

const areaPath = computed(() => {
    if (!points.value) return '';
    return `M 0,${props.height} L ${points.value.replace(/ /g, ' L ')} L ${props.width},${props.height} Z`;
});
</script>

<template>
    <svg
        v-if="data.length > 0"
        :width="width"
        :height="height"
        :viewBox="`0 0 ${width} ${height}`"
        class="inline-block overflow-visible"
        aria-hidden="true"
    >
        <path
            :d="areaPath"
            :fill="color"
            fill-opacity="0.08"
        />
        <polyline
            fill="none"
            :stroke="color"
            stroke-width="1.5"
            stroke-linecap="round"
            stroke-linejoin="round"
            :points="points"
        />
    </svg>
</template>
