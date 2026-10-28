// 上岸账本 · 第一个服务器
// 现在只有一个功能：你问它 /ping，它回一句话
// 证明"服务器活着"，这就是今天全部的目标

import { serve } from '@hono/node-server';
import { Hono } from 'hono';

const app = new Hono();

// 路由：浏览器/前端 访问 http://localhost:3000/ping 时，执行这个函数
app.get('/ping', (c) => {
  return c.json({
    ok: true,
    msg: '上岸账本活着',
    time: new Date().toISOString(),
  });
});

// 启动：在 3000 端口守着，等有人来访问
serve({ fetch: app.fetch, port: 3000 }, (info) => { //这里fetch的是{app.fetch:https://localhost},port是":3000" ,正式上线时需换回正式地址和端口 ;
  console.log(`服务器已启动: http://localhost:${info.port}/ping`);
});

const pingHandler = (c:any) => {
  console.log('② 接单时刻：有客人来了', new Date().toISOString())
  return c.json({ ok: true, msg: '上岸账本活着' })
}


console.log('① 登记时刻：app.get 执行中', new Date().toISOString())
app.get('/ping', pingHandler)
