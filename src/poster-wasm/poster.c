// Draws the badge on a poster: kRead, kOverlay, kPaint and kWrite of src/poster-engine.mjs, with the
// same output byte for byte. A change to the drawing is made in both, then built with build.sh.
// Every poster that JavaScript refuses is refused here with a trap, which leaves this instance in an
// unknown state: src/poster-wasm.mjs then goes on with a new one.
typedef unsigned char u8; typedef unsigned short u16; typedef unsigned int u32; typedef unsigned long long u64;
typedef short i16; typedef int i32;
#include "tables.h"
#include <wasm_simd128.h>
#define SLOW static __attribute__((noinline))
#define EXPORT(n) __attribute__((export_name(#n)))
#define INL static inline __attribute__((always_inline))
#define need(ok) do{ if(__builtin_expect(!(ok),0)) __builtin_trap(); }while(0)
enum { SRC_MAX=512000, OUT_MAX=1048576, COEF_MAX=1400000, LAYER_MAX=512*110 };
static u8 src[SRC_MAX+64] __attribute__((aligned(16)));
static u8 out[OUT_MAX+4096] __attribute__((aligned(16)));
static i16 coef[COEF_MAX] __attribute__((aligned(16)));
static float layer[4*LAYER_MAX] __attribute__((aligned(16)));
static u8 ink[LAYER_MAX], mask[8192], text[49152];
static struct { double s,width,tx,ty; i32 color,count; struct { double x,opacity; i32 w,top,h,at,len,pad; } item[128]; } label;
EXPORT(source_id) u32 source_id(void){return SOURCE_ID;}
EXPORT(src_ptr) u8* src_ptr(void){return src;}
EXPORT(out_ptr) u8* out_ptr(void){return out;}
EXPORT(label_ptr) void* label_ptr(void){return &label;}
EXPORT(text_ptr) u8* text_ptr(void){return text;}
EXPORT(src_size) i32 src_size(void){return SRC_MAX;}
EXPORT(text_size) i32 text_size(void){return sizeof text;}
EXPORT(max_items) i32 max_items(void){return sizeof label.item/sizeof label.item[0];}

typedef struct { u32 lut[1024]; i32 base[17],stop[17]; u8 set,standard; } Table;
typedef struct { i32 id,a,b,qi,pred,dcSet,dc,ac,cols,rows,stride; const u8*q; i16*coef; } Part;
static Table huff[8]; // 0-3 DC, 4-7 AC
static u8 quant[4][64], quantSet[4];
static Part parts[3];
static struct { i32 w,h,A,B,nx,ny,nc,progressive; } fr;
static struct { i32 on,p,left,count; u64 bits; } rest;
static i32 len;
INL i32 word(i32 i){return src[i]<<8|src[i+1];}
INL i32 ceildiv(i32 a,i32 b){return (a+b-1)/b;}

static i32 is_standard(i32 from,i32 to){
  for(i32 s=0;s<(i32)sizeof KDHT;){
    i32 size=17; for(i32 i=1;i<=16;i++)size+=KDHT[s+i];
    if(KDHT[s]==src[from]){
      if(size!=to-from)return 0;
      for(i32 i=1;i<size;i++)if(KDHT[s+i]!=src[from+i])return 0;
      return 1;
    }
    s+=size;
  }
  return 0;
}
static void read_tables(i32 p,i32 end){
  while(p<end){
    i32 id=src[p++],start=p;
    need(!(id&~19)&&(p+=16)<=end);
    Table*t=&huff[id>>4<<2|(id&3)];
    __builtin_memset(t->lut,0,sizeof t->lut);
    i32 code=0;
    for(i32 n=1;n<=16;n++){
      i32 count=src[start+n-1];
      t->base[n]=p-code; t->stop[n]=code+count;
      need(t->stop[n]<(1<<n)&&p+count<=end);
      for(i32 j=0;j<count;j++,code++){
        u32 v=(u32)src[p++]<<5|n;
        if(n<=10)for(i32 k=code<<(10-n);k<(code+1)<<(10-n);k++)t->lut[k]=v;
      }
      code*=2;
    }
    t->set=1; t->standard=is_standard(start-1,p);
  }
}

typedef struct { i32 p,left,eob; u32 bits; } Bits;
static Bits r;
SLOW void fill(i32 n){
  while(r.left<n){
    need(r.p<len);
    u8 b=src[r.p++];
    if(b==255){ if(src[r.p]){r.p--;break;} r.p++; }
    r.bits=r.bits<<8|b; r.left+=8;
  }
}
SLOW i32 take(i32 n){
  if(r.left<n)fill(n);
  need((r.left-=n)>=0);
  return r.bits>>r.left&((1u<<n)-1);
}
SLOW i32 sym(const Table*t){
  if(r.left<10)fill(10);
  u32 v=t->lut[(r.left>=10?r.bits>>(r.left-10):r.bits<<(10-r.left))&1023];
  if(v){ need((r.left-=v&31)>=0); return v>>5; }
  i32 code=take(10);
  for(i32 n=11;n<=16;n++){
    code=2*code+take(1);
    if(code<t->stop[n]){ i32 at=t->base[n]+code; need(at>=0&&at<len); return src[at]; }
  }
  __builtin_trap();
}
SLOW i32 extend(i32 n){ i32 v=take(n); return v<1<<(n-1)?v+1-(1<<n):v; }

static i32 scan(i32 p,Part**list,i32 nl,i32 interval,i32 start,i32 last,i32 hi,i32 lo){
  r=(Bits){p,0,0,0};
  const i32 step=1<<lo;
  Part*c0=list[0];
  i32 count=nl==1?c0->cols*c0->rows:fr.nx*fr.ny;
  for(i32 j=0;j<nl;j++){
    list[j]->pred=0;
    if(!start&&!hi)need(list[j]->dc>=0);
    if(last)need(list[j]->ac>=0);
  }
  i32 mx=0,my=0,until=interval;
  const i32 across=nl==1?c0->cols:fr.nx;
  for(i32 i=0;i<count;i++){
    if(interval&&i&&i==until){
      until+=interval;
      while(src[r.p]==255&&src[r.p+1]==255&&r.p<len)r.p++;
      need(src[r.p]==255&&src[r.p+1]==208+((i/interval-1)&7)); r.p+=2;
      r.left=r.eob=0; r.bits=0;
      for(i32 j=0;j<nl;j++)list[j]->pred=0;
    }
    for(i32 j=0;j<nl;j++){
      Part*c=list[j];
      const i32 V=nl==1?1:c->b,U=nl==1?1:c->a;
      for(i32 v=0;v<V;v++)for(i32 u=0;u<U;u++){
        i16*d=c->coef+((my*V+v)*c->stride+mx*U+u)*64;
        if(!start){
          if(hi)d[0]|=take(1)<<lo;
          else{
            i32 n=sym(&huff[c->dc]); need(n<=11);
            if(n)c->pred+=extend(n);
            d[0]=c->pred<<lo;
          }
          if(!last)continue;
        }
        i32 k=start?start:1;
        const Table*ac=&huff[c->ac];
        if(!hi){
          if(r.eob){r.eob--;continue;}
          while(k<=last){
            i32 s=sym(ac),run=s>>4,n=s&15;
            if(!n){
              if(run==15){k+=16;continue;}
              if(run)r.eob=(1<<run)+take(run)-1;
              break;
            }
            k+=run; need(k<=last&&n<=10);
            d[k++]=extend(n)<<lo;
          }
          continue;
        }
        while(k<=last){
          i32 zeros=64,add=0;
          if(!r.eob){
            i32 s=sym(ac); zeros=s>>4;
            if(s&15){need((s&15)==1);add=take(1)?step:-step;}
            else if(zeros<15){r.eob=(1<<zeros)+take(zeros);zeros=64;}
          }
          while(k<=last){
            i16*x=d+k++;
            if(*x){ i32 q=*x; if(take(1)&&!((q<0?-q:q)&step))*x=q+(q<0?-step:step); }
            else if(zeros--==0){*x=add;break;}
          }
        }
        if(r.eob)r.eob--;
      }
    }
    if(++mx==across){mx=0;my++;}
  }
  need(r.left<8&&src[r.p]==255&&r.p<len);
  return r.p;
}

// The rows under the badge of a baseline poster. 64 bits are read ahead; a symbol and its value
// need 27 at most.
static u64 ahead; static i32 aheadLeft,aheadAt;
SLOW void refill(void){
  u32 x;
  if(aheadAt+4<=len){
    __builtin_memcpy(&x,src+aheadAt,4);
    if(!((~x-0x01010101u)&x&0x80808080u)){ ahead=ahead<<32|__builtin_bswap32(x); aheadLeft+=32; aheadAt+=4; return; }
  }
  while(aheadLeft<=32){
    if(aheadAt>=len)return;
    u8 b=src[aheadAt++];
    if(b==255){ if(src[aheadAt]){aheadAt--;return;} aheadAt++; }
    ahead=ahead<<8|b; aheadLeft+=8;
  }
}
// The next symbol (low byte) and the value after it (above).
INL i32 pair(const Table*t){
  if(aheadLeft<32)refill();
  // Short of bits: a marker follows. The missing ones count as zeros and are then refused below.
  u32 w=aheadLeft>=32?ahead>>(aheadLeft-32):ahead<<(32-aheadLeft);
  u32 v=t->lut[w>>22]; i32 used,s;
  if(__builtin_expect(v!=0,1)){used=v&31;s=v>>5;}
  else{
    s=-1; used=11;
    for(;used<=16;used++){ i32 code=w>>(32-used); if(code<t->stop[used]){s=src[t->base[used]+code];break;} }
    need(s>=0);
  }
  i32 n=s&15,x=0;
  need(n<=11);
  if(n){ x=w<<used>>(32-n); if(x<1<<(n-1))x+=1-(1<<n); }
  need((aheadLeft-=used+n)>=0);
  return x<<8|s;
}
static void scan_rows(i32 p,i32 count){
  ahead=0;aheadLeft=0;aheadAt=p;
  for(i32 i=0;i<3;i++)parts[i].pred=0;
  i32 mx=0,my=0;
  for(i32 m=0;m<count;m++){
    for(i32 i=0;i<3;i++){
      Part*c=&parts[i]; const Table*ac=&huff[c->ac],*dc=&huff[c->dc];
      for(i32 v=0;v<c->b;v++)for(i32 u=0;u<c->a;u++){
        i16*d=c->coef+((my*c->b+v)*c->stride+mx*c->a+u)*64;
        i32 e=pair(dc); need((e&255)<=11);
        d[0]=c->pred+=e>>8;
        for(i32 k=1;k<64;k++){
          e=pair(ac); i32 n=e&15;
          if(!n){ if((e&255)==240){k+=15;continue;} need(e==0); break; }
          k+=e>>4&15; need(k<64&&n<=10);
          d[k]=e>>8;
        }
      }
    }
    if(++mx==fr.nx){mx=0;my++;}
  }
  rest.on=1;rest.p=aheadAt;rest.bits=ahead;rest.left=aheadLeft;rest.count=count;
}

static void read_jpeg(i32 rowsOnly){
  i32 p=2,restart=0,seen=0,scans=0;
  __builtin_memset(quantSet,0,4); rest.on=0;
  for(i32 i=0;i<8;i++)huff[i].set=0;
  need(word(0)==65496);
  while(p<len){
    need(src[p++]==255);
    while(p<len&&src[p]==255)p++;
    i32 tag=src[p++];
    if(tag==217){
      need(seen&&scans);
      for(i32 i=0;i<fr.nc;i++){need(parts[i].dcSet&&quantSet[parts[i].qi]);parts[i].q=quant[parts[i].qi];}
      return;
    }
    i32 end=p+word(p); p+=2;
    need(end>=p&&end<=len);
    if(tag==219){
      while(p<end){
        i32 idx=src[p++]; need(idx<4&&p+64<=end);
        for(i32 i=0;i<64;i++)need(quant[idx][i]=src[p+i]);
        quantSet[idx]=1; p+=64;
      }
    }else if(tag==196)read_tables(p,end);
    else if(tag==221)restart=word(p);
    else if(tag>=192&&tag<=194){
      i32 h=word(p+1),w=word(p+3),nc=src[p+5];
      need(!seen&&src[p]==8&&w>=64&&w<=512&&h>=64&&h<=1024&&w*h<=400000&&(nc==3||nc==1)&&end==p+6+nc*3);
      p+=6;
      for(i32 i=0;i<nc;i++,p+=3){
        i32 id=src[p],a=src[p+1]>>4,b=src[p+1]&15,qi=src[p+2];
        need(a>=1&&b>=1&&a<=2&&b<=2&&(!i||a*b==1)&&qi<4&&id<4);
        for(i32 j=0;j<i;j++)need(parts[j].id!=id);
        parts[i]=(Part){.id=id,.a=a,.b=b,.qi=qi,.dc=-1,.ac=-1};
      }
      i32 A=parts[0].a,B=parts[0].b;
      fr.w=w;fr.h=h;fr.A=A;fr.B=B;fr.nc=nc;fr.nx=ceildiv(w,8*A);fr.ny=ceildiv(h,8*B);fr.progressive=tag==194;
      seen=1;
      i32 at=0;
      for(i32 i=0;i<nc;i++){
        Part*c=&parts[i];
        c->cols=ceildiv(w*c->a,8*A);c->rows=ceildiv(h*c->b,8*B);c->stride=fr.nx*c->a;
        c->coef=coef+at; at+=c->stride*fr.ny*c->b*64;
      }
      need(at<=COEF_MAX);
    }else if(tag==218){
      Part*list[3]; i32 count=src[p++];
      need(seen&&++scans<=32&&count>=1&&count<=fr.nc&&p+count*2+3==end);
      for(i32 i=0;i<count;i++){
        i32 id=src[p++],sel=src[p++],dc=sel>>4,ac=sel&15; Part*c=0;
        for(i32 j=0;j<fr.nc;j++)if(parts[j].id==id)c=&parts[j];
        need(c); for(i32 j=0;j<i;j++)need(list[j]!=c);
        c->dc=dc<4&&huff[dc].set?dc:-1; c->ac=ac<4&&huff[4+ac].set?4+ac:-1; list[i]=c;
      }
      i32 start=src[p++],last=src[p++],hi=src[p]>>4,lo=src[p++]&15;
      need(start<=last&&last<=63&&lo<=13&&(!hi||hi==lo+1));
      need(fr.progressive?(start==0?last==0:count==1):(!start&&last==63&&!hi&&!lo));
      if(!start&&!hi)for(i32 i=0;i<count;i++)list[i]->dcSet=1;
      i32 rows=ceildiv(ceildiv(72*fr.w,340),8*fr.B);
      i32 fast=rowsOnly&&!fr.progressive&&!restart&&count==3&&rows<fr.ny;
      for(i32 i=0;fast&&i<3;i++){
        Part*c=list[i];
        fast=c==&parts[i]&&quantSet[c->qi]&&c->dc==(i?1:0)&&c->ac==(i?5:4)&&huff[c->dc].standard&&huff[c->ac].standard;
      }
      if(scans==1)for(i32 i=0;i<fr.nc;i++){ // only the rows that will be read
        Part*c=&parts[i];
        __builtin_memset(c->coef,0,(fast?rows+1:fr.ny)*c->b*c->stride*128);
      }
      if(fast){
        scan_rows(p,rows*fr.nx+1);
        for(i32 i=0;i<3;i++)parts[i].q=quant[parts[i].qi];
        return;
      }
      p=scan(p,list,count,restart,start,last,hi,lo);
      continue;
    }else need((tag>=224&&tag<=239)||tag==254);
    p=end;
  }
  __builtin_trap();
}

static double jsround(double x){ double f=__builtin_floor(x); return x-f>=.5?f+1:f; }
INL double dmin(double a,double b){return a<b?a:b;}
INL double dmax(double a,double b){return a>b?a:b;}
static i32 oLeft,oStride,oH,oTop,oN;
static i32 b64(u8 c){return c>='a'?c-'a'+26:c>='A'?c-'A':c>='0'?c-'0'+52:c=='+'?62:c=='/'?63:-1;}
static void glyph(const u8*s,i32 n,i32 size){
  // base64, then runs: 1, length, value
  __builtin_memset(mask,0,size);
  i32 at=0,state=0,run=0; u32 acc=0,have=0;
  for(i32 i=0;i<n;i++){
    i32 v=b64(s[i]); if(v<0)break;
    acc=acc<<6|v; have+=6;
    if(have<8)continue;
    have-=8; u8 b=acc>>have;
    if(state==0){ if(b==1)state=1; else if(at<size)mask[at++]=b; }
    else if(state==1){run=b;state=2;}
    else{ state=0; for(;run>0;run--)if(at<size)mask[at++]=b; }
  }
}
static void overlay(i32 w){
  double scale=w/340.,ratio=scale*label.s*40;
  i32 left=__builtin_floor((325-label.width-7)*scale),stride=w-left,h=ceildiv(72*w,340),n=stride*h;
  need(left>=0&&n<=LAYER_MAX&&label.count<=max_items());
  __builtin_memset(ink,0,n);
  for(i32 e=0;e<label.count;e++){
    i32 gw=label.item[e].w,gh=label.item[e].h; double opacity=label.item[e].opacity;
    need(gw*gh<=(i32)sizeof mask);
    glyph(text+label.item[e].at,label.item[e].len,gw*gh);
    i32 X=(i32)jsround((label.tx+label.item[e].x*label.s)*scale-3*ratio)-left,Y=jsround(label.ty*scale+label.item[e].top*ratio);
    i32 dw=jsround(gw*ratio),dh=jsround(gh*ratio);
    static u16 col[512]; need(dw<=512);
    for(i32 i=0;i<dw;i++)col[i]=__builtin_floor((i+.5)*gw/dw);
    for(i32 j=0;j<dh;j++){
      if(j+Y<0||j+Y>=h)continue;
      const u8*row=mask+(i32)__builtin_floor((j+.5)*gh/dh)*gw; u8*to=ink+(j+Y)*stride+X;
      for(i32 i=0;i<dw;i++){
        if(X+i<0||X+i>=stride||!row[col[i]])continue;
        double v=row[col[i]]*opacity;
        if(v>to[i])to[i]=v;
      }
    }
  }
  i32 top=h; i32 rgb=label.color,r=rgb>>16,g=rgb>>8&255,b=rgb&255;
  double l=.299*r+.587*g+.114*b,u=(b-l)*.564,v=(r-l)*.713;
  for(i32 j=0;j<h;j++){
    double y=(j+.5)/scale-38,z=dmax(0,dmin(1,(y+23)/46));
    double intensity=.93-.1*z,white=255*.07*(1-z);
    double last=-1,keep=1,body=0,tone=0;
    for(i32 i=0;i<stride;i++){
      double x=(i+left+.5)/scale,dx=dmax(dmax(0,325-label.width+23-x),x-302);
      if(dx!=last){
        last=dx;
        double rad=__builtin_sqrt(dx*dx+y*y),f=dmin(1,dmax(0,(23-rad)*scale+.5));
        double rim=.16*dmax(0,dmin(dmin(1,(rad-22.5)*scale+.5),(23.5-rad)*scale+.5));
        double shadow=.217*dmin(1,dmax(0,(27.1-__builtin_sqrt(dx*dx+(y-3)*(y-3)))/4.5));
        keep=(1-f)*(1-shadow)*(1-rim);body=f*(1-rim);
        tone=(l*intensity+white)*body+255*rim;
        if(keep<1&&j<top)top=j;
      }
      i32 k=j*stride+i; double type=ink[k]/255.,m=intensity*body*(1-type);
      layer[k]=keep;
      layer[k+n]=tone*(1-type)+255*type-128*(1-keep);
      layer[k+2*n]=u*m;layer[k+3*n]=v*m;
    }
  }
  oLeft=left;oStride=stride;oH=h;oTop=top;oN=n;
}
// Both transforms add their terms in the order of the JavaScript engine, two results at a time.
// A term of zero is left out.
#define V(p) wasm_v128_load(p)
static double KINV[64];
SLOW void transform(double*a,const double*basis,const double*turned){
  double c[64] __attribute__((aligned(16)));
  for(i32 x=0;x<64;x+=8){
    v128_t t0=wasm_f64x2_const(0,0),t1=t0,t2=t0,t3=t0;
    for(i32 k=0;k<8;k++){
      double e=a[x+k]; if(e==0)continue;
      v128_t v=wasm_f64x2_splat(e); const double*f=turned+8*k;
      t0=wasm_f64x2_add(t0,wasm_f64x2_mul(V(f),v)); t1=wasm_f64x2_add(t1,wasm_f64x2_mul(V(f+2),v));
      t2=wasm_f64x2_add(t2,wasm_f64x2_mul(V(f+4),v)); t3=wasm_f64x2_add(t3,wasm_f64x2_mul(V(f+6),v));
    }
    wasm_v128_store(c+x,t0);wasm_v128_store(c+x+2,t1);wasm_v128_store(c+x+4,t2);wasm_v128_store(c+x+6,t3);
  }
  for(i32 y=0;y<64;y+=8){
    v128_t t0=wasm_f64x2_const(0,0),t1=t0,t2=t0,t3=t0;
    for(i32 k=0;k<8;k++){
      v128_t v=wasm_f64x2_splat(basis[y+k]); const double*f=c+8*k;
      t0=wasm_f64x2_add(t0,wasm_f64x2_mul(V(f),v)); t1=wasm_f64x2_add(t1,wasm_f64x2_mul(V(f+2),v));
      t2=wasm_f64x2_add(t2,wasm_f64x2_mul(V(f+4),v)); t3=wasm_f64x2_add(t3,wasm_f64x2_mul(V(f+6),v));
    }
    wasm_v128_store(a+y,t0);wasm_v128_store(a+y+2,t1);wasm_v128_store(a+y+4,t2);wasm_v128_store(a+y+6,t3);
  }
}
// The badge over one block: how much of the poster stays, and what is added. Returns 0 when the
// block is left as it is, 1 when nothing of the poster stays, 2 otherwise.
static double keepAt[64] __attribute__((aligned(16))),addAt[64] __attribute__((aligned(16)));
SLOW i32 cover(const float*add,i32 x0,i32 y0,i32 sx,i32 sy){
  i32 plain=1,solid=1,area=sx*sy;
  for(i32 yy=0;yy<8;yy++){
    i32 y=y0+yy*sy;
    for(i32 xx=0;xx<8;xx++){
      i32 x=x0+xx*sx,j=yy*8+xx; double keep=area,tone=0;
      if(x>=0&&x+sx<=oStride&&y+sy<=oH){
        const float*l=layer+y*oStride+x,*t=add+y*oStride+x;
        keep=l[0];tone=t[0];
        if(area>1){
          keep=0;tone=0;
          for(i32 dy=0;dy<sy;dy++)for(i32 dx=0;dx<sx;dx++){keep+=l[dy*oStride+dx];tone+=t[dy*oStride+dx];}
        }
      }
      keepAt[j]=keep;addAt[j]=tone;
      if(keep!=area||tone!=0)plain=0;
      if(keep!=0)solid=0;
    }
  }
  return plain?0:solid?1:2;
}
SLOW void paint_block(i16*d,const u8*q,i32 kind,double area){
  static double a[64] __attribute__((aligned(16)));
  if(kind==1)__builtin_memset(a,0,sizeof a);
  else{
    for(i32 k=0;k<64;k++)a[KZ[k]]=d[k]*q[k];
    transform(a,KINV,KFOR);
  }
  // Without a badge pixel, (a*area+0)/area is a.
  v128_t over=wasm_f64x2_splat(area);
  for(i32 j=0;j<64;j+=2)
    wasm_v128_store(a+j,wasm_f64x2_div(wasm_f64x2_add(wasm_f64x2_mul(V(a+j),V(keepAt+j)),V(addAt+j)),over));
  transform(a,KFOR,KINV);
  for(i32 k=0;k<64;k++){
    double x=a[KZ[k]]/q[k],f=__builtin_floor(x); i32 v=(i32)f+(x-f>=.5);
    d[k]=v>1023?1023:v<(k?-1023:-1024)?(k?-1023:-1024):v;
  }
}
static void paint(void){
  overlay(fr.w);
  if(!KINV[0])for(i32 v=0;v<8;v++)for(i32 x=0;x<8;x++)KINV[8*x+v]=KFOR[8*v+x];
  if(fr.nc==1){
    need(fr.A==1&&fr.B==1);
    i32 size=parts[0].stride*fr.ny*64; need(size*3<=COEF_MAX);
    for(i32 i=1;i<3;i++){parts[i]=parts[0];parts[i].coef=coef+size*i;}
    __builtin_memset(coef+size,0,size*4);
    fr.nc=3;
  }
  for(i32 i=0;i<3;i++){
    Part*c=&parts[i]; i32 sx=fr.A/c->a,sy=fr.B/c->b;
    i32 rows=ceildiv(oH,8*sy); if(rows>c->rows)rows=c->rows;
    for(i32 row=oTop/(8*sy);row<rows;row++)for(i32 col=oLeft/(8*sx);col<c->cols;col++){
      i16*d=c->coef+(row*c->stride+col)*64;
      i32 kind=cover(layer+(i+1)*oN,col*8*sx-oLeft,row*8*sy,sx,sy);
      if(kind)paint_block(d,c->q,kind,sx*sy);
      else for(i32 k=0;k<64;k+=8){
        v128_t v=wasm_i16x8_max(wasm_i16x8_min(V(d+k),wasm_i16x8_splat(1023)),k?wasm_i16x8_splat(-1023):wasm_i16x8_const(-1024,-1023,-1023,-1023,-1023,-1023,-1023,-1023));
        wasm_v128_store(d+k,v);
      }
    }
  }
}

typedef struct { i32 p,left; u64 bits; } Put;
static Put o;
SLOW void flush(void){
  while(o.left>=32){
    u32 x=o.bits>>(o.left-32);
    if(!((~x-0x01010101u)&x&0x80808080u)){ x=__builtin_bswap32(x); __builtin_memcpy(out+o.p,&x,4); o.p+=4; o.left-=32; continue; }
    for(i32 i=0;i<4;i++){ u8 b=o.bits>>(o.left-=8); out[o.p++]=b; if(b==255)out[o.p++]=0; }
  }
}
INL void push(u32 value,i32 n){ o.bits=o.bits<<n|value; o.left+=n; if(o.left>=32)flush(); }
// The code of a run of zeros with the size of the value after it, then the value itself.
SLOW void emit(const u32*table,i32 run,i32 v){
  i32 n=v?32-__builtin_clz(v<0?-v:v):0; need(n<=11);
  u32 code=table[run+n]; need(code);
  push(code>>5<<n|(u32)(v<0?v+(1<<n)-1:v),(code&31)+n);
}
static i32 hp;
static void h8(i32 b){out[hp++]=b;}
static void h16(i32 v){h8(v>>8);h8(v);}
static void hrun(const u8*a,i32 n){__builtin_memcpy(out+hp,a,n);hp+=n;}
static i32 write_jpeg(void){
  static const u8 jfif[14]={74,70,73,70,0,1,1,0,0,1,0,1,0,0};
  const i32 limit=rest.on?len+65536:OUT_MAX; need(limit<=OUT_MAX);
  hp=0; h16(65496);h16(65504);h16(16);hrun(jfif,14);
  h16(65499);h16(2+65*3); for(i32 i=0;i<3;i++){h8(i);hrun(parts[i].q,64);}
  h16(65472);h16(17);h8(8);h16(fr.h);h16(fr.w);h8(3);
  for(i32 i=0;i<3;i++){h8(i+1);h8(parts[i].a*16+parts[i].b);h8(i);}
  h16(65476);h16(2+sizeof KDHT);hrun(KDHT,sizeof KDHT);
  h16(65498);h16(12);h8(3);
  for(i32 i=0;i<3;i++){h8(i+1);h8(i?17:0);parts[i].pred=0;}
  h8(0);h8(63);h8(0);
  o=(Put){hp,0,0};
  i32 total=rest.on?rest.count:fr.nx*fr.ny,mx=0,my=0;
  for(i32 m=0;m<total;m++){
    need(o.p<=limit);
    for(i32 i=0;i<3;i++){
      Part*c=&parts[i]; const u32*ac=KENC[i?3:2],*dc=KENC[i?1:0];
      for(i32 y=0;y<c->b;y++)for(i32 x=0;x<c->a;x++){
        const i16*d=c->coef+((my*c->b+y)*c->stride+mx*c->a+x)*64;
        emit(dc,0,d[0]-c->pred); c->pred=d[0];
        u64 set=0;
        for(i32 k=0;k<4;k++){
          v128_t z=wasm_i32x4_const_splat(0),x=wasm_i8x16_narrow_i16x8(wasm_i16x8_ne(V(d+16*k),z),wasm_i16x8_ne(V(d+16*k+8),z));
          set|=(u64)wasm_i8x16_bitmask(x)<<16*k;
        }
        i32 at=0; set&=~1ull;
        for(;set;set&=set-1){
          i32 k=__builtin_ctzll(set),zeros=k-at-1; at=k;
          for(;zeros>=16;zeros-=16)emit(ac,240,0);
          emit(ac,zeros<<4,d[k]);
        }
        if(at<63)emit(ac,0,0);
      }
    }
    if(++mx==fr.nx){mx=0;my++;}
  }
  if(rest.on){
    // Everything after the badge rows, bit for bit, shifted to the new position.
    i32 end=len-2,q=rest.p;
    for(i32 n=rest.left;n>0;){ i32 k=n>16?16:n; n-=k; push(rest.bits>>n&((1u<<k)-1),k); }
    while(o.left>=8){ u8 b=o.bits>>(o.left-=8); out[o.p++]=b; if(b==255)out[o.p++]=0; }
    const i32 shift=o.left; const u32 low=(1u<<shift)-1;
    u32 acc=o.bits&low; i32 p=o.p;
    while(q<end){
      // Eight bytes at once when neither side holds a 255.
      while(q+8<=end&&p+8<=limit){
        u64 x; __builtin_memcpy(&x,src+q,8);
        if(((~x)-0x0101010101010101ull)&x&0x8080808080808080ull)break;
        x=__builtin_bswap64(x);
        u64 y=shift?(u64)acc<<(64-shift)|x>>shift:x;
        if(((~y)-0x0101010101010101ull)&y&0x8080808080808080ull)break;
        y=__builtin_bswap64(y); __builtin_memcpy(out+p,&y,8);
        acc=(u32)x&low; p+=8; q+=8;
      }
      for(i32 i=0;i<8&&q<end;i++){
        u8 b=src[q++]; if(b==255)need(src[q++]==0);
        acc=acc<<8|b; u8 x=acc>>shift; need(p<=limit);
        out[p++]=x; if(x==255)out[p++]=0;
        acc&=low;
      }
    }
    o.p=p; o.bits=acc; o.left=acc==low?0:shift;
  }
  if(o.left&7){ i32 n=8-(o.left&7); push((1u<<n)-1,n); }
  while(o.left>=8){ u8 b=o.bits>>(o.left-=8); out[o.p++]=b; if(b==255)out[o.p++]=0; }
  hp=o.p; h16(65497); need(hp<=limit);
  return hp;
}
EXPORT(draw) i32 draw(i32 size,i32 rowsOnly){
  need(size>0&&size<=SRC_MAX);
  len=size; __builtin_memset(src+len,255,64);
  read_jpeg(rowsOnly); paint(); return write_jpeg();
}
// Whether the last poster was decoded and encoded in full.
EXPORT(is_full) i32 is_full(void){return !rest.on;}
