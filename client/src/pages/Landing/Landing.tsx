import { Link, useNavigate } from 'react-router-dom';
import './Landing.css';
import LandingDemo from './LandingDemo';
import yanshiFull from '../../features/motion/assets/bosses/yanshi-full.webp';

const MARQUEE_ITEMS = [
  '打怪升级 BOSS FIGHT',
  '深蹲 SQUAT',
  '开合跳 JUMPING JACK',
  '高抬腿 HIGH KNEES',
  '俯卧撑 PUSH-UP',
];

/**
 * 落地页 —— 未登录访客的第一屏。
 * 只讲三件事：产品是什么、谁能注册、从哪里开始。
 * 文案不编数据：不写用户数、营收、合作机构；获奖只陈述事实。
 */
export default function Landing() {
  const navigate = useNavigate();
  const goRegister = () => navigate('/login', { state: { mode: 'register' } });
  const goLogin = () => navigate('/login');
  return (
    <div className="landing">
      <header className="landing-top">
        <Link to="/" className="wordmark" aria-label="动伴首页">动伴<span>·</span></Link>
        <button type="button" className="btn btn--secondary btn--sm" onClick={goLogin}>登录</button>
      </header>

      <main>
        <section className="landing-hero">
          <div className="landing-hero-copy">
            <span className="eyebrow">AI 运动伙伴</span>
            <h1>告别盲练与假装，<br /><span>AI 陪你把每个动作练到位。</span></h1>
            <p className="landing-sub">
              动伴用摄像头看懂你的动作：AI 计数、语音陪练、组局打怪，一个人练也不无聊。
            </p>
            <div className="landing-cta">
              <button type="button" className="primary" onClick={goRegister}>立即注册</button>
              <button type="button" className="secondary" onClick={goLogin}>已有账号登录</button>
              <Link to="/try" className="landing-try">不登录，先试训 →</Link>
            </div>
            <p className="landing-note">试训用真实摄像头计数，不计 XP、不保存记录，登录后成绩才会留下。</p>
          </div>
          <LandingDemo bossImage={yanshiFull} />
        </section>

        <section className="landing-school card" aria-label="注册说明">
          <h2>谁能注册</h2>
          <p>目前开放 <b>吉林大学</b>（@mails.jlu.edu.cn / @jlu.edu.cn 邮箱注册）。</p>
          <p>吉林体育学院正在内测，暂未开放注册，开放后会在这里说明。</p>
        </section>

        <section className="landing-features" aria-label="动伴能做什么">
          <article className="card">
            <h3>AI 动作训练</h3>
            <p>打开摄像头就能练：深蹲、开合跳、高抬腿……自动计数，还会告诉你动作哪里不到位。</p>
          </article>
          <article className="card">
            <h3>组局打怪</h3>
            <p>和朋友组个局一起运动，打怪、升级、冲榜，运动这件事有人陪才坚持得下去。</p>
          </article>
          <article className="card">
            <h3>成长与装备</h3>
            <p>每次训练都换成 XP、等级和装备，练得越多，角色长得越快。</p>
          </article>
        </section>

        <section className="landing-boss" aria-label="组局打怪">
          <div className="landing-boss-copy">
            <span className="eyebrow">组局打怪</span>
            <h2>一个人练会偷懒，<br />一群人打怪不会。</h2>
            <p>和朋友组个局一起运动：摄像头计数变成伤害，打怪、升级、冲榜，练完当场结算。</p>
            <button type="button" className="landing-boss-cta" onClick={goRegister}>组个局试试</button>
          </div>
          <div className="landing-boss-stage">
            <img src={yanshiFull} alt="熬夜魇狮" loading="lazy" />
            <div className="landing-boss-hp">
              <span>熬夜魇狮 · 首领</span>
              <div className="landing-boss-hp-bar"><i /></div>
            </div>
          </div>
        </section>

        <section className="landing-steps" aria-labelledby="landing-steps-title">
          <div className="landing-marquee">
            <div className="landing-marquee-track">
              {[0, 1, 2].map((copy) => (
                <div className="landing-marquee-group" key={copy} aria-hidden={copy > 0}>
                  {MARQUEE_ITEMS.map((item) => (
                    <span key={item}>{item}<i aria-hidden="true">/</i></span>
                  ))}
                </div>
              ))}
            </div>
          </div>
          <span className="eyebrow">HOW IT WORKS</span>
          <h2 id="landing-steps-title">你只管练，<span>数交给它</span></h2>
          <p className="landing-steps-intro">没有手环，没有秒表，不用腾出手点屏幕。手机往前面一架，剩下的事它全包了。</p>
          <ol>
            <li>
              <b aria-hidden="true">01</b>
              <h3>架好手机</h3>
              <p>摄像头对准全身，站进画面就行。不用穿戴设备，不用手动点计数——手要留着撑地和出拳。</p>
            </li>
            <li>
              <b aria-hidden="true">02</b>
              <h3>选动作开练</h3>
              <p>选一个动作，摄像头实时看懂你的动作，自动计数。</p>
            </li>
            <li>
              <b aria-hidden="true">03</b>
              <h3>练完就结算</h3>
              <p>每次计数都变成伤害和 XP，打怪升级，练完当场结算。</p>
            </li>
          </ol>
        </section>
      </main>

      <footer className="landing-foot">
        <p>动伴 MoveMate · 2026 年吉客松 Hackathon 主题赛道一等奖、AI 原生应用一等奖</p>
      </footer>
    </div>
  );
}
