// One job per worker, so decoded pixels can be released as soon as the PNG is ready.
self.onmessage=async({data:{blob,turns}})=>{
    try{
        const bitmap=await createImageBitmap(blob);
        try{
            const {width,height}=bitmap;
            const canvas=new OffscreenCanvas(turns%2?height:width,turns%2?width:height);
            const ctx=canvas.getContext('2d');
            ctx.translate(canvas.width/2,canvas.height/2);
            ctx.rotate(turns*Math.PI/2);
            ctx.drawImage(bitmap,-width/2,-height/2);
            self.postMessage(await canvas.convertToBlob({type:'image/png'}))
        }finally{bitmap.close()}
    }catch{self.postMessage(null)}
};
