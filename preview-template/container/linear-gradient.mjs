/** RN preview only. Keep the native package import intact in delivered code. */
export function previewLinearGradient(target) {
  if (target !== 'rn') return;
  const id = '\0pixelprint:rn-gradient';
  return {
    name: 'pixelprint-rn-linear-gradient',
    enforce: 'pre',
    resolveId(source) {
      if (source === 'react-native-linear-gradient') return id;
    },
    load(source) {
      if (source !== id) return;
      return `
import React from 'react';
import {View} from 'react-native';
const point = (p, x, y) => [p?.x ?? p?.[0] ?? x, p?.y ?? p?.[1] ?? y];
export const LinearGradient = React.forwardRef(function LinearGradient({colors,locations,start,end,useAngle,angle=45,angleCenter,style,onLayout,...props},ref) {
  const [[w,h],resize]=React.useState([1,1]);
  const [x0,y0]=point(start,.5,0), [x1,y1]=point(end,.5,1);
  const [cx,cy]=useAngle?point(angleCenter,.5,.5):[(x0+x1)/2,(y0+y1)/2];
  const dx=(x1-x0)*w,dy=(y1-y0)*h;
  const rad=useAngle?angle*Math.PI/180:Math.atan2(dx,-dy);
  const ux=Math.sin(rad),uy=-Math.cos(rad);
  const span=Math.abs(w*ux)+Math.abs(h*uy)||1;
  const mid=.5+((cx-.5)*w*ux+(cy-.5)*h*uy)/span;
  const scale=useAngle?1:Math.hypot(dx,dy)/span;
  const stops=colors.map((color,i)=>color+' '+(100*(mid+((locations?.[i]??i/(colors.length-1))-.5)*scale))+'%');
  const backgroundImage='linear-gradient('+rad*180/Math.PI+'deg,'+stops.join(',')+')';
  return React.createElement(View,{...props,ref,style:[style,{backgroundImage}],onLayout:e=>{
    const {width,height}=e.nativeEvent.layout;
    if(width>0&&height>0&&(w!==width||h!==height)) resize([width,height]);
    onLayout?.(e);
  }});
});
export default LinearGradient;`;
    },
  };
}
